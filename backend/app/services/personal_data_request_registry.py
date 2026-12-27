"""CAP-50. Registro e estado administrativo, sem operação nos dados da ficha."""

from datetime import datetime
from typing import Literal
from uuid import UUID, uuid4

from fastapi import HTTPException
from pydantic import BaseModel
from sqlalchemy import select, text

from app.db.models import AppUser, Pessoa, UserRole
from app.deps import ADMIN_ROLE

RequestKind = Literal["ver", "corrigir", "apagar"]
RequestState = Literal["recebido", "em_analise", "concluido", "recusado"]
_FIELDS = "protocolo, tipo, estado, registrado_em, atualizado_em"


class Receipt(BaseModel):
    protocolo: UUID
    tipo: RequestKind
    estado: RequestState
    registrado_em: datetime
    atualizado_em: datetime


class AdminReceipt(Receipt):
    nome: str | None


def schema_ready(db):
    return db.scalar(text("""
        select count(*) = 13 and bool_and(has_column_privilege(relation, campo, operacao))
        from (select to_regclass('public.pedido_dados_titular') as relation) as storage
        cross join (values
            ('protocolo','SELECT'), ('igreja_id','SELECT'), ('pessoa_id','SELECT'),
            ('tipo','SELECT'), ('estado','SELECT'), ('registrado_em','SELECT'),
            ('atualizado_em','SELECT'), ('protocolo','INSERT'), ('igreja_id','INSERT'),
            ('pessoa_id','INSERT'), ('tipo','INSERT'), ('estado','UPDATE'),
            ('atualizado_em','UPDATE')
        ) as acesso(campo, operacao)
        where relation is not null
    """)) is True


def current_scope(db, user, *, administrative=False):
    tenant, account = UUID(user.igreja_id), UUID(user.app_user_id)
    stored = db.execute(select(AppUser.status, AppUser.pessoa_id).where(
        AppUser.id == account, AppUser.igreja_id == tenant,
        AppUser.clerk_user_id == user.clerk_user_id,
    ).with_for_update()).one_or_none()
    if stored is None or stored.status != "ativo":
        raise HTTPException(403, "Acesso indisponível.")
    if administrative:
        has_admin = db.scalar(select(UserRole.id).where(
            UserRole.user_id == account, UserRole.igreja_id == tenant,
            UserRole.papel == ADMIN_ROLE,
        ).with_for_update(read=True))
        if has_admin is None:
            raise HTTPException(403, "Acesso indisponível.")
        return {"igreja": tenant}
    if stored.pessoa_id is None or db.scalar(select(Pessoa.id).where(
        Pessoa.id == stored.pessoa_id, Pessoa.igreja_id == tenant,
        Pessoa.arquivada_em.is_(None),
    ).with_for_update(read=True)) is None:
        raise HTTPException(403, "Acesso indisponível.")
    return {"igreja": tenant, "pessoa": stored.pessoa_id}


def register(db, scope, kind):
    parameters = {**scope, "tipo": kind, "protocolo": uuid4()}
    row = db.execute(text(f"""
        insert into public.pedido_dados_titular (protocolo, igreja_id, pessoa_id, tipo)
        values (:protocolo, :igreja, :pessoa, :tipo)
        on conflict (igreja_id, pessoa_id, tipo)
            where pessoa_id is not null and estado in ('recebido', 'em_analise')
        do nothing returning {_FIELDS}
    """), parameters).mappings().one_or_none()
    if row is None:
        row = db.execute(text(f"""
            select {_FIELDS} from public.pedido_dados_titular
            where igreja_id=:igreja and pessoa_id=:pessoa and tipo=:tipo
              and estado in ('recebido', 'em_analise')
        """), parameters).mappings().one_or_none()
    if row is None:
        raise HTTPException(409, "O estado do pedido mudou. Tente novamente.")
    return Receipt.model_validate(row)


def read(db, scope, protocol):
    row = db.execute(text(f"""
        select {_FIELDS} from public.pedido_dados_titular
        where igreja_id=:igreja and pessoa_id=:pessoa and protocolo=:protocolo
    """), {**scope, "protocolo": protocol}).mappings().one_or_none()
    if row is None:
        raise HTTPException(404, "Pedido indisponível.")
    return Receipt.model_validate(row)


def list_admin(db, scope, limit, offset):
    rows = db.execute(text("""
        select r.protocolo, r.tipo, r.estado, r.registrado_em, r.atualizado_em, p.nome
        from public.pedido_dados_titular r
        left join public.pessoas p on p.igreja_id=r.igreja_id and p.id=r.pessoa_id
          and p.arquivada_em is null
        where r.igreja_id=:igreja
        order by r.registrado_em desc, r.protocolo
        limit :limite offset :inicio
    """), {**scope, "limite": limit, "inicio": offset}).mappings()
    return [AdminReceipt.model_validate(row) for row in rows]


def update_state(db, scope, protocol, state):
    row = db.execute(text(f"""
        update public.pedido_dados_titular
        set atualizado_em=case when estado<>:estado then now() else atualizado_em end,
            estado=:estado
        where igreja_id=:igreja and protocolo=:protocolo
        returning {_FIELDS}
    """), {**scope, "protocolo": protocol, "estado": state}).mappings().one_or_none()
    if row is None:
        raise HTTPException(404, "Pedido indisponível.")
    return Receipt.model_validate(row)
