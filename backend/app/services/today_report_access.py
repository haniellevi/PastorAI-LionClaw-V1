"""Releitura de acesso aos contadores de Hoje dentro do tenant da sessão."""

import datetime as dt
import uuid
from dataclasses import replace

from fastapi import HTTPException
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.db.models import AppUser, Celula, CelulaReuniao, Pessoa, UserRole
from app.deps import CurrentUser
from app.domain.cell_weekly_coverage import WeeklyMeeting, coverage_weeks, meeting_coverage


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

def read_today_reports(
    db: Session, actor: CurrentUser, now: dt.datetime, page: int, page_size: int
) -> dict:
    if "lider_celula" not in actor.roles:
        raise HTTPException(403, "Acesso restrito")
    initial, person = read_report_access(db, actor)
    if "lider_celula" not in initial.roles:
        raise HTTPException(403, "Acesso alterado")

    igreja = uuid.UUID(actor.igreja_id)
    owned = select(Celula.id).where(
        Celula.igreja_id == igreja, Celula.ativo.is_(True), Celula.lider_id == person
    )
    items = []
    cells = set()
    if person is not None:
        _, previous = coverage_weeks(now)
        meeting = CelulaReuniao
        rows = db.execute(
            select(
                meeting.id, meeting.data, meeting.hora, meeting.status,
                meeting.relatorio_status, meeting.celula_id,
            )
            .where(
                meeting.igreja_id == igreja,
                meeting.celula_id.in_(owned),
                meeting.data.between(previous, now.date()),
                meeting.relatorio_status == "pendente",
                meeting.status != "cancelada",
            )
            .order_by(meeting.data, meeting.id)
        )
        for meeting_id, date, hour, status, report_status, cell_id in rows:
            coverage = meeting_coverage(WeeklyMeeting(meeting_id, date, hour, status, report_status), now)
            if coverage.status in {"pendente", "atrasado", "horario_indefinido"}:
                cells.add(cell_id)
                items.append(coverage)

    start = (page - 1) * page_size
    result = {
        "items": items[start:start + page_size],
        "total": len(items),
        "pendentes": sum(item.status in {"pendente", "atrasado"} for item in items),
        "atrasados": sum(item.status == "atrasado" for item in items),
        "sem_horario": sum(item.status == "horario_indefinido" for item in items),
    }
    if cells and not cells.issubset(db.scalars(owned.where(Celula.id.in_(cells)))):
        raise HTTPException(403, "Acesso alterado")
    final, final_person = read_report_access(db, actor)
    if "lider_celula" not in final.roles or final_person != person:
        raise HTTPException(403, "Acesso alterado")
    return result
