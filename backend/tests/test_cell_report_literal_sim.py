from dataclasses import replace
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from app.domain.cell_report_workflow import (
    CELL_REPORT_SCOPE_KEY_PREFIX,
    cell_report_confirmation_command,
    start_cell_report_workflow_from_text,
)
from app.domain.whatsapp_task_confirmation import (
    ConversationBinding,
    DeliveredTask,
    TaskKind,
)
from app.services.cell_report_literal_sim import (
    DeliveredReport,
    LiteralSimRejected,
    select_report_command,
)

NOW = datetime(2026, 1, 1, tzinfo=UTC)


def selection(monkeypatch, *, enabled=True, count=1, text=" sIm ", change=lambda report: report):
    binding = ConversationBinding(*(uuid4() for _ in range(5)))
    meeting = uuid4()
    reports = tuple(change(DeliveredReport(
        task=DeliveredTask(uuid4(), binding, TaskKind.REPORT, uuid4(),
                           NOW - timedelta(seconds=2), NOW + timedelta(seconds=2)),
        meeting_id=meeting,
        workflow=start_cell_report_workflow_from_text(
            correlation_key=CELL_REPORT_SCOPE_KEY_PREFIX + "a" * 64,
            text="1 presentes, 0 visitantes, 0 decisões, oferta 0",
        ),
    )) for _ in range(count))

    def source(*args, **kwargs):
        assert enabled
        return binding, NOW - timedelta(seconds=1), reports

    return select_report_command(
        object(), text=text, source=source if enabled else None,
        igreja_id=binding.igreja_id, conversation_id=binding.conversation_id,
        person_id=binding.person_id, inbound_id=uuid4(), meeting_id=meeting, now=NOW,
    ), reports


def test_unique_delivered_summary_uses_existing_code(monkeypatch):
    command, reports = selection(monkeypatch)
    assert command == cell_report_confirmation_command(reports[0].workflow)


def test_disabled_and_coded_paths_keep_original_text(monkeypatch):
    assert selection(monkeypatch, enabled=False)[0] == " sIm "
    assert selection(monkeypatch, text="CONFIRMAR RELATORIO ABC")[0] == "CONFIRMAR RELATORIO ABC"


@pytest.mark.parametrize("count,code", [(0, "NO_CURRENT_SUMMARY"), (2, "USE_REPORT_CODE")])
def test_absent_and_ambiguous_summary_do_not_confirm(monkeypatch, count, code):
    with pytest.raises(LiteralSimRejected, match=code):
        selection(monkeypatch, count=count)


@pytest.mark.parametrize("change", [
    lambda report: replace(report, meeting_id=uuid4()),
    lambda report: replace(report, task=replace(report.task, expires_at=NOW)),
    lambda report: replace(report, task=replace(
        report.task, binding=replace(report.task.binding, igreja_id=uuid4()),
    )),
])
def test_wrong_meeting_expiry_or_scope_fail_closed(monkeypatch, change):
    with pytest.raises(LiteralSimRejected):
        selection(monkeypatch, change=change)


def test_literal_sim_reaches_existing_staging_without_commit(monkeypatch):
    from app.services import cell_report_whatsapp_coordinator as coordinator
    from tests import test_cell_report_whatsapp_coordinator as existing

    monkeypatch.setattr(coordinator, "_utc_now", lambda: NOW)
    monkeypatch.setattr(coordinator, "require_tenant_scope", lambda *args, **kwargs: None)
    identity = existing._identity()
    db = existing._session_for(identity, text="SIM")
    workflow = start_cell_report_workflow_from_text(
        correlation_key=CELL_REPORT_SCOPE_KEY_PREFIX + "a" * 64,
        text="1 presentes, 0 visitantes, 0 decisões, oferta 0",
    )
    command = cell_report_confirmation_command(workflow)
    binding = ConversationBinding(
        existing.TENANT, existing.CONVERSATION, uuid4(), existing.ACTOR, uuid4(),
    )
    report = DeliveredReport(
        DeliveredTask(uuid4(), binding, TaskKind.REPORT, uuid4(),
                      NOW - timedelta(seconds=2), NOW + timedelta(seconds=2)),
        existing.MEETING, workflow,
    )

    def source(session, church, conversation, person, inbound):
        assert session is db
        assert (church, conversation, person, inbound) == (
            existing.TENANT, existing.CONVERSATION, existing.ACTOR, identity.inbound_message_id,
        )
        return binding, NOW - timedelta(seconds=1), (report,)

    def stage(session, **kwargs):
        assert session is db
        assert kwargs["command"] == command
        return object()

    monkeypatch.setattr(coordinator, "stage_confirmed_cell_report_turn", stage)
    coordinator.stage_confirmed_whatsapp_cell_report(
        db, turn_identity=identity, target=existing._target(identity),
        reply_reservation=coordinator.CellReportReplyReservation(
            existing.REPLY, existing._expected_confirmation_key(identity),
        ),
        consent_gate=existing._PermittingGate(),
        literal_sim_enabled=True, literal_sim_source=source,
    )
    assert db.commit_calls == db.rollback_calls == 0


def test_exact_inbound_replay_keeps_original_command():
    binding = ConversationBinding(*(uuid4() for _ in range(5)))
    inbound, meeting = uuid4(), uuid4()

    def report(text, **kwargs):
        return DeliveredReport(
            DeliveredTask(uuid4(), binding, TaskKind.REPORT, uuid4(),
                          NOW - timedelta(seconds=2), NOW + timedelta(seconds=2)),
            meeting,
            start_cell_report_workflow_from_text(
                correlation_key=scope_key, text=text,
            ),
            **kwargs,
        )

    scope_key = CELL_REPORT_SCOPE_KEY_PREFIX + "a" * 64
    original = report(
        "1 presentes, 0 visitantes, 0 decisões, oferta 0",
        replay_of_inbound=inbound,
    )
    newer = report("2 presentes, 0 visitantes, 0 decisões, oferta 0")
    assert select_report_command(
        object(), text="SIM",
        source=lambda *_: (binding, NOW - timedelta(seconds=1), (original, newer)),
        igreja_id=binding.igreja_id, conversation_id=binding.conversation_id,
        person_id=binding.person_id, inbound_id=inbound, meeting_id=meeting, now=NOW,
    ) == cell_report_confirmation_command(original.workflow)
