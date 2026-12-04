"""CAP55b — convite de fonovisita com aceite em 24h.

Endpoints (só existem com a chave aberta; fechada = 404 "Not Found", igual a
rota não registrada, antes de autenticação ou banco):
  - GET  /consolidacao/convites?after=<uuid>
  - POST /consolidacao/{consolidacao_id}/convites
  - POST /consolidacao/{consolidacao_id}/convites/{convite_id}/resposta

O convite NÃO muda o responsável. Só o aceite dentro de 24h promove, e só se o
responsável atual ainda for o do momento do convite ("comparar e trocar").
O GET nunca grava: estados vencidos ou superados aparecem por projeção.
A coleção antiga ``/consolidacao/atribuicoes*`` continua inexistente.
"""

from __future__ import annotations

import datetime as dt
import uuid
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel
from sqlalchemy import and_, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.db.models import (
    AppUser,
    Consolidacao,
    ConsolidacaoConvite,
    ConsolidacaoEtapa,
    Pessoa,
    UserRole,
)
from app.db.session import get_db
from app.deps import CurrentUser, get_current_user
from app.domain.consolidation import CONSOLIDATION_ROLES
from app.domain.work_queue import can_resolve
from app.routers.pipeline import _pipeline_scope_filters
from app.services.consolidacao_convites import (
    PRAZO_ACEITE,
    STATUS_PENDENTE,
    close_pending,
    consolidacao_fechada,
    current_convites_marco,
    db_now,
    projected_status,
)

PAGE_SIZE = 50
_PG_UNIQUE_VIOLATION = "23505"
# Leitura: coordenação (CONSOLIDATION_ROLES, admin implícito) + líderes com
# escopo de pipeline, limitados às próprias responsabilidades e convites válidos.
_READ_ROLES = [*CONSOLIDATION_ROLES, "lider_g12", "lider_celula"]

InvitationStatus = Literal[
    "atribuida", "aceita", "recusada", "expirada", "substituida", "obsoleta"
]


def require_convites_ativos() -> dt.datetime:
    marco = current_convites_marco()
    if marco is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not Found")
    return marco


router = APIRouter(
    prefix="/consolidacao",
    tags=["consolidacao-convites"],
    dependencies=[Depends(require_convites_ativos)],
)


class ConsolidationInvitationOut(BaseModel):
    id: str
    consolidacaoId: str
    responsavelId: str
    status: InvitationStatus
    prazoAceite: str
    autoatribuicao: bool


class AssignmentTrackOut(BaseModel):
    id: str
    pessoaId: str
    pessoaNome: str
    responsavelId: str | None
    convite: ConsolidationInvitationOut | None
    etapasConfirmadas: list[str]
    tiposNecessarios: list[str]
    prazoConexao: str | None


class AssignmentPageOut(BaseModel):
    items: list[AssignmentTrackOut]
    nextCursor: str | None


class InviteRequest(BaseModel):
    responsavelId: uuid.UUID


class AnswerRequest(BaseModel):
    aceitar: bool


def _iso(value: dt.datetime | None) -> str | None:
    return value.isoformat() if value is not None else None


def _invitation_out(
    convite: ConsolidacaoConvite, status_value: str
) -> ConsolidationInvitationOut:
    return ConsolidationInvitationOut(
        id=str(convite.id),
        consolidacaoId=str(convite.consolidacao_id),
        responsavelId=str(convite.responsavel_id),
        status=status_value,
        prazoAceite=convite.prazo_aceite.isoformat(),
        autoatribuicao=bool(convite.autoatribuicao),
    )


def _tipos_necessarios(
    consolidacao: Consolidacao, etapas_confirmadas: set[str]
) -> list[str]:
    tipos = ["fonovisita"]
    if (
        consolidacao.prazo_conexao is not None
        and "conectou_celula" not in etapas_confirmadas
    ):
        tipos.append("conectar_celula")
    return tipos


def _confirmed_stages(
    db: Session, igreja_id: uuid.UUID, consolidacao_ids: list[uuid.UUID]
) -> dict[uuid.UUID, set[str]]:
    result: dict[uuid.UUID, set[str]] = {cid: set() for cid in consolidacao_ids}
    if not consolidacao_ids:
        return result
    rows = db.execute(
        select(ConsolidacaoEtapa.consolidacao_id, ConsolidacaoEtapa.etapa).where(
            ConsolidacaoEtapa.igreja_id == igreja_id,
            ConsolidacaoEtapa.consolidacao_id.in_(consolidacao_ids),
            ConsolidacaoEtapa.concluida.is_(True),
        )
    ).all()
    for consolidacao_id, etapa in rows:
        if etapa:
            result[consolidacao_id].add(etapa)
    return result


def _lock_consolidacao(
    db: Session, igreja_id: uuid.UUID, consolidacao_id: uuid.UUID
) -> Consolidacao:
    consolidacao = db.execute(
        select(Consolidacao)
        .where(
            Consolidacao.id == consolidacao_id,
            Consolidacao.igreja_id == igreja_id,
        )
        .with_for_update()
    ).scalar_one_or_none()
    if consolidacao is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Consolidação não encontrada",
        )
    return consolidacao


def _recipient_ineligibility(
    db: Session,
    *,
    igreja_id: uuid.UUID,
    recipient_id: uuid.UUID,
    consolidacao: Consolidacao,
    tipos: list[str],
) -> str | None:
    """Motivo em português se o destinatário NÃO pode receber o convite.

    Filtros (todos): conta ativa no tenant; Pessoa vinculada e não arquivada;
    ``can_resolve`` para todos os tipos necessários; a Pessoa da consolidação
    dentro do escopo de pipeline DO DESTINATÁRIO (sem a própria pessoa).
    """

    recipient = db.execute(
        select(AppUser).where(
            AppUser.id == recipient_id,
            AppUser.igreja_id == igreja_id,
            or_(AppUser.status.is_(None), AppUser.status == "ativo"),
        )
    ).scalar_one_or_none()
    if recipient is None:
        return "Responsável não encontrado ou inativo"
    if recipient.pessoa_id is None:
        return "O responsável precisa ter um cadastro de pessoa vinculado"
    pessoa_ativa = db.execute(
        select(Pessoa.id).where(
            Pessoa.id == recipient.pessoa_id,
            Pessoa.igreja_id == igreja_id,
            Pessoa.arquivada_em.is_(None),
        )
    ).scalar_one_or_none()
    if pessoa_ativa is None:
        return "O cadastro de pessoa do responsável está arquivado"
    roles = frozenset(
        str(role)
        for role in db.execute(
            select(UserRole.papel).where(
                UserRole.igreja_id == igreja_id,
                UserRole.user_id == recipient.id,
            )
        )
        .scalars()
        .all()
    )
    if not all(can_resolve(roles, tipo) for tipo in tipos):
        return "O responsável não tem papel para fazer este acompanhamento"
    recipient_user = CurrentUser(
        app_user_id=str(recipient.id),
        clerk_user_id=recipient.clerk_user_id or "",
        igreja_id=str(igreja_id),
        email=recipient.email,
        nome=recipient.nome,
        roles=roles,
    )
    in_scope = db.execute(
        select(Pessoa.id).where(
            Pessoa.id == consolidacao.pessoa_id,
            *_pipeline_scope_filters(db, recipient_user, allow_own_person=False),
        )
    ).scalar_one_or_none()
    if in_scope is None:
        return "Esta pessoa está fora do escopo do responsável"
    return None


@router.get("/convites", response_model=AssignmentPageOut)
def list_convites(
    after: uuid.UUID | None = Query(default=None),
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(get_current_user),
    marco: dt.datetime = Depends(require_convites_ativos),
) -> AssignmentPageOut:
    if not current_user.has_any_role(_READ_ROLES):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Você não tem permissão para ver os convites",
        )
    igreja_id = uuid.UUID(current_user.igreja_id)
    coordenacao = current_user.has_any_role(CONSOLIDATION_ROLES)

    stmt = (
        select(Consolidacao, Pessoa.nome)
        .join(
            Pessoa,
            and_(
                Pessoa.id == Consolidacao.pessoa_id,
                Pessoa.igreja_id == Consolidacao.igreja_id,
            ),
        )
        .where(
            Consolidacao.igreja_id == igreja_id,
            Consolidacao.concluida.is_(False),
            Consolidacao.abandonada_em.is_(None),
            *_pipeline_scope_filters(db, current_user, allow_own_person=False),
        )
        .order_by(Consolidacao.id)
        .limit(PAGE_SIZE + 1)
    )
    if not coordenacao:
        # Contrato 291e457b §2.3: líder que não é coordenação lê SÓ as
        # consolidações do próprio escopo em que já é o responsável ou em que
        # tem convite `atribuida` efetivamente válido para si (mesmas regras da
        # projeção: não anterior ao marco, no prazo, responsável inalterado).
        me = uuid.UUID(current_user.app_user_id)
        convite_valido_para_mim = (
            select(ConsolidacaoConvite.id)
            .where(
                ConsolidacaoConvite.igreja_id == igreja_id,
                ConsolidacaoConvite.consolidacao_id == Consolidacao.id,
                ConsolidacaoConvite.responsavel_id == me,
                ConsolidacaoConvite.status == STATUS_PENDENTE,
                ConsolidacaoConvite.criada_em >= marco,
                ConsolidacaoConvite.prazo_aceite > func.clock_timestamp(),
                ConsolidacaoConvite.responsavel_anterior_id.is_not_distinct_from(
                    Consolidacao.responsavel_id
                ),
            )
            .correlate(Consolidacao)
            .exists()
        )
        stmt = stmt.where(
            or_(Consolidacao.responsavel_id == me, convite_valido_para_mim)
        )
    if after is not None:
        stmt = stmt.where(Consolidacao.id > after)
    rows = db.execute(stmt).all()
    has_more = len(rows) > PAGE_SIZE
    rows = rows[:PAGE_SIZE]
    ids = [consolidacao.id for consolidacao, _ in rows]

    etapas = _confirmed_stages(db, igreja_id, ids)
    latest: dict[uuid.UUID, ConsolidacaoConvite] = {}
    if ids:
        convites_stmt = (
            select(ConsolidacaoConvite)
            .where(
                ConsolidacaoConvite.igreja_id == igreja_id,
                ConsolidacaoConvite.consolidacao_id.in_(ids),
            )
            .order_by(
                ConsolidacaoConvite.consolidacao_id,
                ConsolidacaoConvite.criada_em.desc(),
                ConsolidacaoConvite.id.desc(),
            )
        )
        if not coordenacao:
            convites_stmt = convites_stmt.where(
                ConsolidacaoConvite.responsavel_id
                == uuid.UUID(current_user.app_user_id)
            )
        for convite in db.execute(convites_stmt).scalars().all():
            latest.setdefault(convite.consolidacao_id, convite)

    now = db_now(db) if latest else None
    items: list[AssignmentTrackOut] = []
    for consolidacao, pessoa_nome in rows:
        confirmadas = etapas.get(consolidacao.id, set())
        convite = latest.get(consolidacao.id)
        convite_out = None
        if convite is not None and now is not None:
            convite_out = _invitation_out(
                convite,
                projected_status(
                    convite, consolidacao=consolidacao, marco=marco, now=now
                ),
            )
        items.append(
            AssignmentTrackOut(
                id=str(consolidacao.id),
                pessoaId=str(consolidacao.pessoa_id),
                pessoaNome=pessoa_nome,
                responsavelId=(
                    str(consolidacao.responsavel_id)
                    if consolidacao.responsavel_id
                    else None
                ),
                convite=convite_out,
                etapasConfirmadas=sorted(confirmadas),
                tiposNecessarios=_tipos_necessarios(consolidacao, confirmadas),
                prazoConexao=_iso(consolidacao.prazo_conexao),
            )
        )
    return AssignmentPageOut(
        items=items,
        nextCursor=str(ids[-1]) if has_more and ids else None,
    )


@router.post(
    "/{consolidacao_id}/convites", response_model=ConsolidationInvitationOut
)
def create_convite(
    consolidacao_id: uuid.UUID,
    payload: InviteRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(get_current_user),
    marco: dt.datetime = Depends(require_convites_ativos),
) -> ConsolidationInvitationOut:
    if not current_user.has_any_role(CONSOLIDATION_ROLES):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Você não tem permissão para registrar convites",
        )
    igreja_id = uuid.UUID(current_user.igreja_id)
    actor_id = uuid.UUID(current_user.app_user_id)
    recipient_id = payload.responsavelId

    consolidacao = _lock_consolidacao(db, igreja_id, consolidacao_id)
    if consolidacao_fechada(consolidacao):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Esta consolidação já foi encerrada",
        )

    # Ator precisa existir NESTE tenant (FK composta de atribuida_por):
    # admin de plataforma destacado ou conta de outra igreja recebe 403, nunca 500.
    actor_ok = db.execute(
        select(AppUser.id).where(
            AppUser.id == actor_id, AppUser.igreja_id == igreja_id
        )
    ).scalar_one_or_none()
    if actor_ok is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Sua conta não pertence a esta igreja",
        )

    etapas = _confirmed_stages(db, igreja_id, [consolidacao.id])[consolidacao.id]
    tipos = _tipos_necessarios(consolidacao, etapas)
    motivo = _recipient_ineligibility(
        db,
        igreja_id=igreja_id,
        recipient_id=recipient_id,
        consolidacao=consolidacao,
        tipos=tipos,
    )
    if motivo is not None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=motivo
        )
    if consolidacao.responsavel_id == recipient_id:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Esta pessoa já é a responsável",
        )

    now = db_now(db)
    pendente = db.execute(
        select(ConsolidacaoConvite)
        .where(
            ConsolidacaoConvite.igreja_id == igreja_id,
            ConsolidacaoConvite.consolidacao_id == consolidacao.id,
            ConsolidacaoConvite.status == STATUS_PENDENTE,
        )
        .with_for_update()
    ).scalar_one_or_none()
    if pendente is not None:
        real = projected_status(
            pendente, consolidacao=consolidacao, marco=marco, now=now
        )
        if (
            real == STATUS_PENDENTE
            and pendente.responsavel_id == recipient_id
            and recipient_id != actor_id
        ):
            db.commit()
            return _invitation_out(pendente, STATUS_PENDENTE)
        close_pending(
            db, pendente, "substituida" if real == STATUS_PENDENTE else real
        )

    autoatribuicao = recipient_id == actor_id
    convite = ConsolidacaoConvite(
        igreja_id=igreja_id,
        consolidacao_id=consolidacao.id,
        responsavel_id=recipient_id,
        responsavel_anterior_id=consolidacao.responsavel_id,
        atribuida_por=actor_id,
        status="aceita" if autoatribuicao else STATUS_PENDENTE,
        autoatribuicao=autoatribuicao,
        criada_em=now,
        prazo_aceite=now + PRAZO_ACEITE,
        encerrado_em=now if autoatribuicao else None,
    )
    db.add(convite)
    try:
        db.flush()
    except IntegrityError as exc:
        db.rollback()
        if getattr(getattr(exc, "orig", None), "pgcode", None) == _PG_UNIQUE_VIOLATION:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Já existe um convite pendente para esta consolidação",
            ) from exc
        raise
    if autoatribuicao:
        # Comparar e trocar sob a trava da consolidação.
        consolidacao.responsavel_id = actor_id
        db.flush()
    db.refresh(convite)
    db.commit()
    return _invitation_out(convite, convite.status)


@router.post(
    "/{consolidacao_id}/convites/{convite_id}/resposta",
    response_model=ConsolidationInvitationOut,
)
def answer_convite(
    consolidacao_id: uuid.UUID,
    convite_id: uuid.UUID,
    payload: AnswerRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(get_current_user),
    marco: dt.datetime = Depends(require_convites_ativos),
) -> ConsolidationInvitationOut:
    igreja_id = uuid.UUID(current_user.igreja_id)
    me = uuid.UUID(current_user.app_user_id)

    consolidacao = _lock_consolidacao(db, igreja_id, consolidacao_id)
    convite = db.execute(
        select(ConsolidacaoConvite)
        .where(
            ConsolidacaoConvite.id == convite_id,
            ConsolidacaoConvite.igreja_id == igreja_id,
            ConsolidacaoConvite.consolidacao_id == consolidacao.id,
        )
        .with_for_update()
    ).scalar_one_or_none()
    if convite is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Convite não encontrado"
        )
    if convite.responsavel_id != me:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Este convite é de outra pessoa",
        )
    if convite.status != STATUS_PENDENTE:
        db.commit()
        return _invitation_out(convite, convite.status)

    real = projected_status(
        convite, consolidacao=consolidacao, marco=marco, now=db_now(db)
    )
    if real != STATUS_PENDENTE:
        close_pending(db, convite, real)
        db.commit()
        return _invitation_out(convite, convite.status)

    etapas = _confirmed_stages(db, igreja_id, [consolidacao.id])[consolidacao.id]
    motivo = _recipient_ineligibility(
        db,
        igreja_id=igreja_id,
        recipient_id=me,
        consolidacao=consolidacao,
        tipos=_tipos_necessarios(consolidacao, etapas),
    )
    if motivo is not None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=motivo)

    if payload.aceitar:
        close_pending(db, convite, "aceita")
        consolidacao.responsavel_id = me
        db.flush()
    else:
        close_pending(db, convite, "recusada")
    db.commit()
    return _invitation_out(convite, convite.status)
