"""Pedidos de abertura e nomeação, com aplicação exclusiva pela Central."""
from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException
from pydantic import (
    BaseModel,
    ConfigDict,
    StringConstraints,
    ValidationError,
    model_validator,
)
from sqlalchemy import ColumnElement, and_, case, column, func, select, text
from sqlalchemy.engine import RowMapping
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db.models import Celula, Pessoa
from app.db.session import get_db
from app.deps import CurrentUser, get_current_user, require_central
from app.routers._common import Page, PaginationParams
from app.routers.cells import _cell_read_scope_filters
from app.routers.contacts import _contact_scope_conditions
from app.services.cell_leadership import (
    set_cell_leadership,
    validate_new_effective_leader,
)
from app.services.cell_member_management import retirar_quem_vai_liderar

router = APIRouter(prefix="/pedidos-lideranca")
Db = Annotated[Session, Depends(get_db)]
Usuario = Annotated[CurrentUser, Depends(get_current_user)]
Central = Annotated[CurrentUser, Depends(require_central)]
Texto = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
INDISPONIVEL = "Pedidos de liderança indisponíveis no momento."


class Campos(BaseModel):
    pessoa_id: UUID
    celula_id: UUID | None = None
    nome: Texto | None = None
    bairro: Texto | None = None
    cobertura: Texto | None = None


class Pedido(Campos):
    model_config = ConfigDict(extra="forbid")
    id: UUID

    @model_validator(mode="wrap")
    @classmethod
    def validar(cls, dados, handler):
        try:
            pedido = handler(dados)
        except ValidationError:
            raise HTTPException(422, "Confira os dados da solicitação.") from None
        campos = (pedido.nome, pedido.bairro, pedido.cobertura)
        if pedido.celula_id is None and not all(campos):
            raise HTTPException(422, "Informe nome, bairro e cobertura da célula.")
        if pedido.celula_id is not None and any(campos):
            raise HTTPException(422, "Selecione apenas a célula e a pessoa para a nomeação.")
        return pedido


class Recusa(BaseModel):
    model_config = ConfigDict(extra="forbid")
    motivo: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]

    @model_validator(mode="wrap")
    @classmethod
    def validar(cls, dados, handler):
        try:
            return handler(dados)
        except ValidationError:
            raise HTTPException(422, "Escreva o motivo da recusa, com até 2.000 letras.") from None


class Pendente(Campos):
    id: UUID
    pessoa_id: UUID | None
    candidato: str
    celula_nome: str | None = None


class MeuPedido(Pendente):
    situacao: Literal["aguardando", "aprovada", "rejeitada"]
    criada_em: datetime
    decidida_em: datetime | None = None
    motivo_recusa: str | None = None


class Resultado(BaseModel):
    id: UUID
    celula_id: UUID | None = None


class Capacidade(BaseModel):
    solicitar: bool
    aprovar: bool


def _exigir_chave() -> None:
    if not get_settings().celulas_pedidos_lideranca_enabled:
        raise HTTPException(404, INDISPONIVEL)


def _autorizar(
    db: Session, user: CurrentUser, *, aprovar: bool = False,
) -> tuple[Capacidade, UUID | None]:
    _exigir_chave()
    tenant, autor = UUID(user.igreja_id), UUID(user.app_user_id)
    central = user.has_any_role(["admin", "pastor"])
    parametros = {"t": tenant, "u": autor, "sub": user.clerk_user_id}
    if aprovar or central:
        ator = db.execute(text("""
            select u.pessoa_id from app_users u join user_roles r
              on r.igreja_id = u.igreja_id and r.user_id = u.id
            where u.igreja_id = (select i.id from igrejas i where i.id = :t for key share)
              and u.id = :u and u.clerk_user_id = :sub and u.status = 'ativo'
              and r.papel in ('admin', 'pastor')
            limit 1 for share of u, r nowait
        """), parametros).first()
    elif user.has_role("lider_celula"):
        ator = db.execute(text("""
            select u.pessoa_id from app_users u join user_roles r
              on r.igreja_id = u.igreja_id and r.user_id = u.id
            join celulas c on c.igreja_id = u.igreja_id and c.lider_id = u.pessoa_id
            where u.igreja_id = :t and u.id = :u and u.clerk_user_id = :sub
              and u.status = 'ativo' and r.papel = 'lider_celula' and c.ativo
            limit 1 for share of u, r, c nowait
        """), parametros).first()
    else:
        ator = None
    if ator is None:
        raise HTTPException(403, "Acesso aos pedidos de liderança indisponível.")

    disponivel = db.execute(text("""
        select coalesce(bool_and(has_column_privilege(rel, coluna, operacao)), false)
        from (select to_regclass('public.pedidos_lideranca') as rel) tabela
        cross join (values
            ('SELECT', array['igreja_id','id','autor_id','pessoa_id','celula_id',
                             'lider_anterior_id','nome','bairro','cobertura','criada_em',
                             'decidida_em','resultado_id','motivo_recusa']),
            ('INSERT', array['igreja_id','id','autor_id','pessoa_id','celula_id',
                             'lider_anterior_id','nome','bairro','cobertura']),
            ('UPDATE', array['decidida_em','decisor_id','resultado_id','motivo_recusa'])
        ) as permissoes(operacao, colunas)
        cross join lateral unnest(colunas) as campos(coluna)
        where rel is not null and (operacao <> 'UPDATE' or :central)
    """), {"central": central or aprovar}).scalar()
    if not disponivel:
        raise HTTPException(503, INDISPONIVEL)
    return Capacidade(solicitar=True, aprovar=central), ator.pessoa_id


def _falha(db: Session, exc: SQLAlchemyError) -> HTTPException:
    db.rollback()
    original = getattr(exc, "orig", None)
    codigo = getattr(original, "sqlstate", None) or getattr(original, "pgcode", None)
    if codigo in {"40P01", "55P03", "40001"}:
        return HTTPException(409, "Outra alteração está em andamento. Tente novamente.")
    return HTTPException(503, INDISPONIVEL)


def _celula(db: Session, tenant: UUID, id_celula: UUID, *escopo: ColumnElement[bool]) -> Celula:
    cell = db.execute(select(Celula).where(
        Celula.igreja_id == tenant, Celula.id == id_celula, Celula.ativo.is_(True),
        *escopo,
    ).with_for_update()).scalar_one_or_none()
    if cell is None:
        raise HTTPException(404, "Célula ativa não encontrada.")
    return cell


@router.get("/capacidade")
def capacidade(db: Db, user: Usuario) -> Capacidade:
    try:
        acesso, _ = _autorizar(db, user)
        return acesso
    except SQLAlchemyError as exc:
        raise _falha(db, exc) from None


_PEDIDOS_DA_IGREJA = """
    select s.id, p.id as pessoa_id, s.celula_id, s.nome, s.bairro, s.cobertura,
           coalesce(p.nome, 'Ficha indisponível') as candidato, c.nome as celula_nome
    from public.pedidos_lideranca s left join pessoas p
      on p.igreja_id = s.igreja_id and p.id = s.pessoa_id
    left join celulas c on c.igreja_id = s.igreja_id and c.id = s.celula_id
    where s.igreja_id = :t
"""

_PAGINA_DO_AUTOR = text("""
    select igreja_id, id, pessoa_id, celula_id, nome, bairro, cobertura,
           criada_em, decidida_em, motivo_recusa,
           case when decidida_em is null then 'aguardando'
                when motivo_recusa is null then 'aprovada' else 'rejeitada' end as situacao
    from public.pedidos_lideranca
    where igreja_id = :t and autor_id = :autor
    order by criada_em desc, id desc limit :limite offset :inicio
""").columns(*(column(nome) for nome in (
    "igreja_id", "id", "pessoa_id", "celula_id", "nome", "bairro", "cobertura",
    "criada_em", "decidida_em", "motivo_recusa", "situacao",
))).subquery()


@router.get("")
def pendentes(db: Db, user: Central) -> list[Pendente]:
    try:
        _autorizar(db, user, aprovar=True)
        rows = db.execute(text(f"""{_PEDIDOS_DA_IGREJA}
            and s.decidida_em is null order by s.criada_em, s.id limit 50
        """), {"t": UUID(user.igreja_id)}).mappings()
        return [Pendente.model_validate(dict(row)) for row in rows]
    except SQLAlchemyError as exc:
        raise _falha(db, exc) from None


@router.get("/meus")
def meus(
    db: Db, user: Usuario, pagina: Annotated[PaginationParams, Depends()],
) -> Page[MeuPedido]:
    """Pedidos de quem pergunta, do mais novo ao mais antigo, com a situação de cada um.

    Não exige o papel de líder: nomear outra pessoa para a própria célula tira esse papel
    de quem pediu, e é aí que ele quer ver o resultado.
    """
    _exigir_chave()
    parametros = {"t": UUID(user.igreja_id), "autor": UUID(user.app_user_id)}
    try:
        total = db.execute(text("""
            select count(*) from public.pedidos_lideranca
            where igreja_id = :t and autor_id = :autor
        """), parametros).scalar_one()
        s = _PAGINA_DO_AUTOR.c
        # O painel distingue nomeação de abertura pela presença de celula_id.
        celula_indisponivel = case((s.celula_id.is_not(None), UUID(int=0)))
        consulta = select(
            s.id, Pessoa.id.label("pessoa_id"), s.nome, s.bairro, s.cobertura,
            s.criada_em, s.decidida_em, s.motivo_recusa, s.situacao,
            func.coalesce(Pessoa.nome, "Ficha indisponível").label("candidato"),
            func.coalesce(Celula.id, celula_indisponivel).label("celula_id"),
            Celula.nome.label("celula_nome"),
        ).select_from(_PAGINA_DO_AUTOR).outerjoin(
            Pessoa, and_(
                Pessoa.igreja_id == s.igreja_id, Pessoa.id == s.pessoa_id,
                *_contact_scope_conditions(db, user, include_assigned_conversation=True),
            ),
        ).outerjoin(Celula, and_(
            Celula.igreja_id == s.igreja_id, Celula.id == s.celula_id,
            *_cell_read_scope_filters(db, user),
        )).order_by(s.criada_em.desc(), s.id.desc())
        rows = db.execute(consulta, {**parametros, "limite": pagina.limit, "inicio": pagina.offset}).mappings()
        itens = [MeuPedido.model_validate(dict(row)) for row in rows]
    except SQLAlchemyError as exc:
        raise _falha(db, exc) from None
    return Page(items=itens, page=pagina.page, pageSize=pagina.page_size, total=total)


_PEDIDO_EXISTENTE = text("""
    select autor_id, pessoa_id, celula_id, nome, bairro, cobertura
    from public.pedidos_lideranca where igreja_id = :t and id = :id
""")


def _confirmar_repeticao(existente: RowMapping | None, pedido: Pedido, autor: UUID) -> Resultado:
    if (existente is None or existente["autor_id"] != autor
            or any(existente[k] != getattr(pedido, k) for k in Campos.model_fields)):
        raise HTTPException(409, "Identificador já usado em outra solicitação.")
    return Resultado(id=pedido.id)


@router.post("", status_code=201)
def solicitar(pedido: Pedido, db: Db, user: Usuario) -> Resultado:
    try:
        _autorizar(db, user)
        tenant, autor = UUID(user.igreja_id), UUID(user.app_user_id)
        params = {**pedido.model_dump(), "t": tenant, "autor": autor}
        existente = db.execute(_PEDIDO_EXISTENTE, params).mappings().first()
        if existente is not None:
            return _confirmar_repeticao(existente, pedido, autor)
        cell = None
        if pedido.celula_id is not None:
            cell = _celula(db, tenant, pedido.celula_id, *_cell_read_scope_filters(db, user))
        # Só pode indicar fichas ativas que já vê em Contatos.
        pessoa = db.execute(select(Pessoa.id).where(
            *_contact_scope_conditions(db, user, include_assigned_conversation=True),
            Pessoa.id == pedido.pessoa_id, Pessoa.igreja_id == tenant,
            Pessoa.arquivada_em.is_(None), Pessoa.sem_interesse.is_(False),
        )).scalar_one_or_none()
        if pessoa is None:
            raise HTTPException(404, "Ficha ativa não encontrada.")
        gravado = db.execute(text("""
            insert into public.pedidos_lideranca
              (igreja_id, id, autor_id, pessoa_id, celula_id, lider_anterior_id, nome, bairro, cobertura)
            values (:t, :id, :autor, :pessoa_id, :celula_id, :anterior, :nome, :bairro, :cobertura)
            on conflict (igreja_id, id) do nothing returning id
        """), {**params, "anterior": cell.lider_id if cell else None}).scalar()
        if gravado is None:
            # Em READ COMMITTED a consulta seguinte enxerga a transação vencedora.
            existente = db.execute(_PEDIDO_EXISTENTE, params).mappings().first()
            return _confirmar_repeticao(existente, pedido, autor)
        db.commit()
        return Resultado(id=pedido.id)
    except SQLAlchemyError as exc:
        raise _falha(db, exc) from None


def _para_decidir(
    db: Session, user: CurrentUser, pedido_id: UUID,
) -> tuple[RowMapping, UUID | None]:
    """O pedido, travado, e a ficha de quem decide. Aprovar e recusar pedem o mesmo acesso."""
    _, pessoa_ator = _autorizar(db, user, aprovar=True)
    pedido = db.execute(text("""
        select autor_id, pessoa_id, celula_id, lider_anterior_id, nome, bairro,
               cobertura, resultado_id, motivo_recusa from public.pedidos_lideranca
        where igreja_id = :t and id = :id for update
    """), {"t": UUID(user.igreja_id), "id": pedido_id}).mappings().first()
    if pedido is None:
        raise HTTPException(404, "Solicitação não encontrada.")
    if pedido["autor_id"] == UUID(user.app_user_id) or pedido["pessoa_id"] == pessoa_ator:
        raise HTTPException(403, "Outro integrante da Central precisa decidir este pedido.")
    return pedido, pessoa_ator


@router.post("/{pedido_id}/aprovar")
def aprovar_pedido(pedido_id: UUID, db: Db, user: Central) -> Resultado:
    try:
        pedido, pessoa_ator = _para_decidir(db, user, pedido_id)
        tenant, decisor = UUID(user.igreja_id), UUID(user.app_user_id)
        if pedido["resultado_id"] is not None:
            return Resultado(id=pedido_id, celula_id=pedido["resultado_id"])
        if pedido["motivo_recusa"] is not None:
            raise HTTPException(409, "Este pedido já foi recusado.")
        pessoa_id = pedido["pessoa_id"]
        alvo = pedido["celula_id"]
        if alvo is None:
            cell = Celula(id=uuid4(), igreja_id=tenant, nome=pedido["nome"],
                          endereco=pedido["bairro"], cobertura_espiritual=pedido["cobertura"])
        else:
            cell = _celula(db, tenant, alvo)
            if cell.lider_id != pedido["lider_anterior_id"]:
                raise HTTPException(409, "A liderança da célula mudou. Faça uma nova solicitação.")
        retirar_quem_vai_liderar(db, igreja_id=tenant, pessoa_id=pessoa_id, celula=cell,
                                 actor_id=pessoa_ator)
        if cell.lider_id == pessoa_id:
            validate_new_effective_leader(db, igreja_id=tenant, pessoa_id=pessoa_id,
                                          exclude_cell_id=alvo)
        set_cell_leadership(db, igreja_id=tenant, cell=cell,
                            new_leader_id=pessoa_id, new_active=True)
        db.add(cell)
        db.flush()
        db.execute(text("""
            update public.pedidos_lideranca set decidida_em = now(),
                decisor_id = :decisor, resultado_id = :resultado
            where igreja_id = :t and id = :id
        """), {"t": tenant, "id": pedido_id, "decisor": decisor, "resultado": cell.id})
        db.commit()
        return Resultado(id=pedido_id, celula_id=cell.id)
    except SQLAlchemyError as exc:
        raise _falha(db, exc) from None
    except HTTPException:
        db.rollback()
        raise


@router.post("/{pedido_id}/recusar")
def recusar_pedido(pedido_id: UUID, recusa: Recusa, db: Db, user: Central) -> Resultado:
    """Só registra a decisão. Vale até para pedido que não pode mais ser aprovado."""
    try:
        pedido, _ = _para_decidir(db, user, pedido_id)
        if pedido["resultado_id"] is not None:
            raise HTTPException(409, "Este pedido já foi aprovado.")
        if pedido["motivo_recusa"] not in (None, recusa.motivo):
            raise HTTPException(409, "Este pedido já foi recusado.")
        if pedido["motivo_recusa"] is None:
            db.execute(text("""
                update public.pedidos_lideranca set decidida_em = now(),
                    decisor_id = :decisor, motivo_recusa = :motivo
                where igreja_id = :t and id = :id
            """), {"t": UUID(user.igreja_id), "id": pedido_id,
                   "decisor": UUID(user.app_user_id), "motivo": recusa.motivo})
            db.commit()
        return Resultado(id=pedido_id)
    except SQLAlchemyError as exc:
        raise _falha(db, exc) from None
    except HTTPException:
        db.rollback()
        raise
