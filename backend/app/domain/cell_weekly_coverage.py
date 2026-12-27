"""Cobertura semanal calculada em leitura, sem materializar encontros."""

import datetime as dt
import uuid
from dataclasses import dataclass
from typing import Literal

from app.domain.cell_meetings_schedule import (
    REPORT_SLA_HOURS,
    InvalidDiaReuniao,
    _parse_hora,
    now_in_sao_paulo,
    parse_weekday,
)


@dataclass(frozen=True)
class WeeklyMeeting:
    id: uuid.UUID
    data: dt.date
    hora: str | None
    status: str
    relatorio_status: str


@dataclass(frozen=True)
class MeetingCoverage:
    reuniao_id: uuid.UUID
    data: dt.date
    status: Literal[
        "agendada", "horario_indefinido", "pendente", "atrasado", "enviado", "cancelada"
    ]
    cancelada: bool = False
    inconsistencia: Literal["cancelada_com_envio"] | None = None


@dataclass(frozen=True)
class MissingMeeting:
    data_prevista: dt.date | None
    horario_indefinido: bool


def coverage_weeks(now: dt.datetime) -> tuple[dt.date, dt.date]:
    today = now_in_sao_paulo(now).date()
    monday = today - dt.timedelta(days=today.weekday())
    return monday, monday - dt.timedelta(days=7)


def meeting_start(data: dt.date, hora: str | None) -> dt.datetime | None:
    parts = _parse_hora(hora)
    if parts is None:
        return None
    return now_in_sao_paulo(dt.datetime.combine(data, dt.time(*parts)))


def meeting_coverage(meeting: WeeklyMeeting, now: dt.datetime) -> MeetingCoverage:
    start = meeting_start(meeting.data, meeting.hora)
    cancelled = meeting.status == "cancelada"
    if meeting.relatorio_status == "enviado":
        status = "enviado"
    elif cancelled:
        status = "cancelada"
    elif start is None:
        status = "horario_indefinido"
    elif now < start:
        status = "agendada"
    elif now < start + dt.timedelta(hours=REPORT_SLA_HOURS):
        status = "pendente"
    else:
        status = "atrasado"
    return MeetingCoverage(
        meeting.id,
        meeting.data,
        status,
        cancelada=cancelled,
        inconsistencia="cancelada_com_envio"
        if cancelled and status == "enviado"
        else None,
    )


def cell_weekly_coverage(
    *,
    monday: dt.date,
    now: dt.datetime,
    ativo: bool,
    created_at: dt.datetime,
    dia_reuniao: str | None,
    horario: str | None,
    meetings: list[WeeklyMeeting],
    scheduled_at: dt.datetime | None = None,
) -> list[MeetingCoverage] | MissingMeeting | None:
    """Classifica uma célula já filtrada pelo escopo do leitor."""
    now = now_in_sao_paulo(now)
    end = monday + dt.timedelta(days=7)
    created = now_in_sao_paulo(created_at)
    if not ativo or created > now or created.date() >= end:
        return None

    week_meetings = [
        meeting_coverage(meeting, now)
        for meeting in meetings
        if monday <= meeting.data < end
    ]
    if week_meetings:
        return week_meetings

    if scheduled_at is not None:
        local_start = now_in_sao_paulo(scheduled_at)
        instant = local_start.astimezone(dt.UTC)
        if not monday <= local_start.date() < end:
            return None
        if not created.astimezone(dt.UTC) <= instant <= now.astimezone(dt.UTC):
            return None
        return MissingMeeting(local_start.date(), False)

    try:
        expected_date = monday + dt.timedelta(days=parse_weekday(dia_reuniao))
    except InvalidDiaReuniao:
        return MissingMeeting(None, True)
    start = meeting_start(expected_date, horario)
    if start is None:
        if not created.date() <= expected_date <= now.date():
            return None
        return MissingMeeting(expected_date, True)
    if created > start or now < start:
        return None
    return MissingMeeting(expected_date, False)


@dataclass(frozen=True)
class WeeklyDeclaration:
    igreja_id: uuid.UUID
    celula_id: uuid.UUID
    segunda: dt.date


DeclarationConflict = Literal["duplicidade", "coexistencia_com_reuniao"]


@dataclass(frozen=True)
class WeeklyProjection:
    reunioes: list[MeetingCoverage]
    sem_reuniao: MissingMeeting | None = None
    ausencia_declarada: bool = False
    conflitos: tuple[DeclarationConflict, ...] = ()


def project_cell_week(
    *,
    key: WeeklyDeclaration,
    declarations: tuple[WeeklyDeclaration, ...],
    now: dt.datetime,
    ativo: bool,
    created_at: dt.datetime,
    dia_reuniao: str | None,
    horario: str | None,
    meetings: list[WeeklyMeeting],
    scheduled_at: dt.datetime | None = None,
) -> WeeklyProjection:
    """Projeta uma célula autorizada pelo leitor, com declarações simuladas."""
    now = now_in_sao_paulo(now)
    created = now_in_sao_paulo(created_at)
    if (
        key.segunda not in coverage_weeks(now)
        or not ativo
        or created > now
        or created.date() >= key.segunda + dt.timedelta(days=7)
    ):
        return WeeklyProjection([])

    coverage = cell_weekly_coverage(
        monday=key.segunda,
        now=now,
        ativo=ativo,
        created_at=created,
        dia_reuniao=dia_reuniao,
        horario=horario,
        meetings=meetings,
        scheduled_at=scheduled_at,
    )
    occurrences = coverage if isinstance(coverage, list) else []
    count = declarations.count(key)
    conflicts: list[DeclarationConflict] = []
    if count > 1:
        conflicts.append("duplicidade")
    if count and occurrences:
        conflicts.append("coexistencia_com_reuniao")
    return WeeklyProjection(
        reunioes=occurrences,
        sem_reuniao=coverage
        if not count and isinstance(coverage, MissingMeeting)
        else None,
        ausencia_declarada=count == 1 and not conflicts,
        conflitos=tuple(conflicts),
    )
