"""Releitura de acesso aos contadores de Hoje dentro do tenant da sessão."""

import uuid
from dataclasses import replace

from fastapi import HTTPException
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.db.models import AppUser, Pessoa, UserRole
from app.deps import CurrentUser


def read_report_access(db: Session, actor: CurrentUser) -> tuple[CurrentUser, uuid.UUID | None]:
    igreja_id = uuid.UUID(actor.igreja_id)
    rows = db.execute(
        select(Pessoa.id.label("pessoa_id"), UserRole.papel)
        .select_from(AppUser)
        .outerjoin(
            Pessoa,
            (Pessoa.id == AppUser.pessoa_id)
            & (Pessoa.igreja_id == AppUser.igreja_id)
            & Pessoa.arquivada_em.is_(None),
        )
        .outerjoin(
            UserRole,
            (UserRole.user_id == AppUser.id)
            & (UserRole.igreja_id == AppUser.igreja_id),
        )
        .where(
            AppUser.id == uuid.UUID(actor.app_user_id),
            AppUser.clerk_user_id == actor.clerk_user_id,
            AppUser.igreja_id == igreja_id,
            or_(AppUser.status.is_(None), AppUser.status == "ativo"),
        )
    ).all()
    if not rows:
        raise HTTPException(403, "Acesso inativo")
    roles = frozenset(row.papel for row in rows if row.papel is not None)
    return replace(actor, roles=roles), rows[0].pessoa_id
