import datetime as dt
import uuid

import pytest
from app.domain.cell_weekly_coverage import (
    MissingMeeting,
    WeeklyDeclaration,
    WeeklyMeeting,
    cell_weekly_coverage,
    coverage_weeks,
    project_cell_week,
)

MONDAY = dt.date(2026, 12, 28)
START = dt.datetime(2026, 12, 28, 20)


def coverage(**kwargs):
    return cell_weekly_coverage(
        **(
            {
                "monday": MONDAY,
                "now": START,
                "ativo": True,
                "created_at": START - dt.timedelta(days=10),
                "dia_reuniao": "segunda-feira",
                "horario": "20:00",
                "meetings": [],
            }
            | kwargs
        )
    )


def meeting(data=MONDAY, hora="20:00", status="planejada", report="pendente"):
    return WeeklyMeeting(uuid.uuid4(), data, hora, status, report)


@pytest.mark.parametrize(
    ("delta", "status"),
    [
        (dt.timedelta(microseconds=-1), "agendada"),
        (dt.timedelta(), "pendente"),
        (dt.timedelta(hours=2, microseconds=-1), "pendente"),
        (dt.timedelta(hours=2), "atrasado"),
    ],
)
def test_status_at_exact_boundaries(delta, status):
    assert coverage(meetings=[meeting()], now=START + delta)[0].status == status


def test_absence_stays_separate_at_and_after_start():
    assert coverage(now=START - dt.timedelta(microseconds=1)) is None
    assert coverage() == MissingMeeting(MONDAY, False)
    assert coverage(now=START + dt.timedelta(hours=3)) == MissingMeeting(MONDAY, False)


@pytest.mark.parametrize("hora", [None, "20h", "24:00"])
def test_undefined_time_never_becomes_overdue(hora):
    now = START + dt.timedelta(days=3)
    assert coverage(horario=hora, now=now) == MissingMeeting(MONDAY, True)
    assert (
        coverage(meetings=[meeting(hora=hora)], now=now)[0].status
        == "horario_indefinido"
    )


def test_legacy_day_has_no_inferred_date():
    assert coverage(dia_reuniao="Segunda 20h") == MissingMeeting(None, True)


def test_ignores_inactive_and_cells_created_after_slot():
    assert coverage(ativo=False, meetings=[meeting()]) is None
    now = START + dt.timedelta(days=1)
    assert coverage(created_at=now, now=now) is None
    assert (
        coverage(created_at=now, now=now, monday=MONDAY - dt.timedelta(days=7)) is None
    )


def test_rescheduled_meeting_covers_its_actual_week_and_each_meeting_has_own_status():
    sent = meeting(hora="19:30", report="enviado")
    cancelled = meeting(hora=None, status="cancelada")
    future = meeting(data=MONDAY + dt.timedelta(days=1))
    prev = meeting(data=MONDAY - dt.timedelta(days=1))
    result = coverage(meetings=[sent, cancelled, future, prev])
    assert [(row.reuniao_id, row.status) for row in result] == [
        (sent.id, "enviado"),
        (cancelled.id, "cancelada"),
        (future.id, "agendada"),
    ]
    assert coverage(meetings=[prev]) == MissingMeeting(MONDAY, False)


def test_new_iso_year_begins_at_local_midnight():
    boundary = dt.datetime(2027, 1, 4, 3, tzinfo=dt.UTC)
    assert coverage_weeks(boundary) == (dt.date(2027, 1, 4), MONDAY)
    assert coverage_weeks(boundary - dt.timedelta(microseconds=1))[0] == MONDAY


def test_pending_deadline_may_cross_into_the_next_week_and_year():
    sunday = dt.date(2023, 12, 31)
    previous = sunday - dt.timedelta(days=6)
    new_year = dt.datetime(2024, 1, 1, 4, tzinfo=dt.UTC)
    args = {
        "monday": previous,
        "created_at": dt.datetime(2023, 12, 1),
        "meetings": [meeting(data=sunday, hora="23:00")],
    }
    assert (
        coverage(now=new_year - dt.timedelta(microseconds=1), **args)[0].status
        == "pendente"
    )
    assert coverage(now=new_year, **args)[0].status == "atrasado"


def test_declarations_match_exact_tenant_cell_and_local_monday():
    key = WeeklyDeclaration(uuid.uuid4(), uuid.uuid4(), MONDAY)
    foreign = (
        WeeklyDeclaration(uuid.uuid4(), key.celula_id, MONDAY),
        WeeklyDeclaration(key.igreja_id, uuid.uuid4(), MONDAY),
        WeeklyDeclaration(key.igreja_id, key.celula_id, MONDAY - dt.timedelta(days=7)),
    )
    args = {
        "key": key,
        "now": START,
        "ativo": True,
        "created_at": START,
        "dia_reuniao": "segunda",
        "horario": "20:00",
        "meetings": [],
    }
    missing = project_cell_week(declarations=foreign, **args)
    assert missing.sem_reuniao == MissingMeeting(MONDAY, False)
    assert not missing.ausencia_declarada
    declared = project_cell_week(declarations=(*foreign, key), **args)
    assert declared.ausencia_declarada and declared.sem_reuniao is None
    duplicate = project_cell_week(declarations=(key, key), **args)
    assert duplicate.conflitos == ("duplicidade",)
    assert not duplicate.ausencia_declarada and duplicate.sem_reuniao is None


def test_projection_keeps_all_occurrences_including_inconsistent_sent_cancellation():
    key = WeeklyDeclaration(uuid.uuid4(), uuid.uuid4(), MONDAY)
    result = project_cell_week(
        key=key,
        declarations=(key, key),
        now=START,
        ativo=True,
        created_at=START,
        dia_reuniao=None,
        horario=None,
        meetings=[
            meeting(hora=None, status="cancelada", report="enviado"),
            meeting(status="cancelada"),
            meeting(hora=None),
            meeting(),
        ],
    )
    assert result.conflitos == ("duplicidade", "coexistencia_com_reuniao")
    assert not result.ausencia_declarada and result.sem_reuniao is None
    assert [row.status for row in result.reunioes] == [
        "enviado",
        "cancelada",
        "horario_indefinido",
        "pendente",
    ]
    assert result.reunioes[0].cancelada
    assert result.reunioes[0].inconsistencia == "cancelada_com_envio"


def test_provider_projects_only_current_declarations_without_audit_fields():
    from dataclasses import asdict

    key = WeeklyDeclaration(uuid.uuid4(), uuid.uuid4(), MONDAY)
    history = [
        (key, False, "autor original fictício", "motivo fictício"),
        (key, True, "novo autor fictício", None),
    ]

    def read(rows):
        return project_cell_week(
            key=key,
            declarations=tuple(row_key for row_key, current, *_ in rows if current),
            now=START + dt.timedelta(days=7),
            ativo=True,
            created_at=START - dt.timedelta(days=7),
            dia_reuniao=None,
            horario=None,
            meetings=[],
        )

    only_history = read(history[:1])
    assert not only_history.ausencia_declarada
    assert only_history.sem_reuniao == MissingMeeting(None, True)
    current = read(history)
    assert asdict(current) == {
        "reunioes": [],
        "sem_reuniao": None,
        "ausencia_declarada": True,
        "conflitos": (),
    }
    assert read([*history, history[1]]).conflitos == ("duplicidade",)


@pytest.mark.parametrize("days_ago", [0, 7, 14])
def test_missing_slot_at_exact_local_start_and_window(days_ago):
    key = WeeklyDeclaration(
        uuid.uuid4(), uuid.uuid4(), MONDAY - dt.timedelta(days=days_ago)
    )
    args = {
        "key": key,
        "declarations": (),
        "ativo": True,
        "created_at": START - dt.timedelta(days=21),
        "dia_reuniao": "segunda",
        "horario": "20:00",
        "meetings": [],
    }
    before = (START + dt.timedelta(hours=3)).replace(tzinfo=dt.UTC) - dt.timedelta(
        microseconds=1
    )
    exact = before + dt.timedelta(microseconds=1)
    assert project_cell_week(now=before, **args).sem_reuniao == (
        MissingMeeting(key.segunda, False) if days_ago == 7 else None
    )
    assert project_cell_week(now=exact, **args).sem_reuniao == (
        MissingMeeting(key.segunda, False) if days_ago < 14 else None
    )


def test_cancellation_is_sufficient_and_current_schedule_does_not_fill_historical_time():
    key = WeeklyDeclaration(uuid.uuid4(), uuid.uuid4(), MONDAY)
    cancelled = meeting(hora=None, status="cancelada")
    args = {
        "key": key,
        "declarations": (),
        "now": START + dt.timedelta(days=7),
        "ativo": True,
        "created_at": START,
        "dia_reuniao": "quarta",
        "horario": "22:30",
    }
    covered = project_cell_week(meetings=[cancelled], **args)
    assert covered.sem_reuniao is None and not covered.ausencia_declarada
    assert not covered.conflitos
    assert [(row.reuniao_id, row.status) for row in covered.reunioes] == [
        (cancelled.id, "cancelada"),
    ]
    undefined = project_cell_week(meetings=[meeting(hora=None)], **args)
    assert undefined.reunioes[0].status == "horario_indefinido"
    assert undefined.sem_reuniao is None


def test_missing_schedule_is_a_prompt_to_define_it_only():
    key = WeeklyDeclaration(uuid.uuid4(), uuid.uuid4(), MONDAY)
    result = project_cell_week(
        key=key,
        declarations=(),
        now=START + dt.timedelta(hours=3),
        ativo=True,
        created_at=START,
        dia_reuniao="segunda",
        horario=None,
        meetings=[],
    )
    assert result.sem_reuniao == MissingMeeting(MONDAY, True)
    assert not result.reunioes and not result.ausencia_declarada
