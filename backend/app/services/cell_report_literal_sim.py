"""Translate an eligible SIM into the existing report confirmation command."""

from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime
from uuid import UUID

from app.domain.cell_report_workflow import (
    CellReportWorkflow,
    CellReportWorkflowError,
    cell_report_confirmation_command,
)
from app.domain.whatsapp_task_confirmation import (
    ConversationBinding,
    Decision,
    DeliveredTask,
    TaskKind,
    decide,
)


@dataclass(frozen=True, slots=True)
class DeliveredReport:
    task: DeliveredTask
    meeting_id: UUID
    workflow: CellReportWorkflow = field(repr=False)
    replay_of_inbound: UUID | None = None


# Called inside the existing transaction. The source must lock and enumerate
# all current delivered summaries for the authenticated conversation, including
# other meetings, and validate current permission, consent and proposal revision.
# On re-delivery it must never bind an old inbound to a different proposal.
LiteralSimSource = Callable[
    [object, UUID, UUID, UUID, UUID],
    tuple[ConversationBinding, datetime, tuple[DeliveredReport, ...]] | None,
]


class LiteralSimRejected(ValueError):
    """A reason code for the caller. Carries no report content."""


def select_report_command(
    db: object,
    *,
    text: str,
    source: LiteralSimSource | None,
    igreja_id: UUID,
    conversation_id: UUID,
    person_id: UUID,
    inbound_id: UUID,
    meeting_id: UUID,
    now: datetime,
) -> str:
    command = text.strip()
    if source is None or not command.isascii() or command.upper() != "SIM":
        return text

    context = source(db, igreja_id, conversation_id, person_id, inbound_id)
    if context is None:
        raise LiteralSimRejected("NO_CURRENT_SUMMARY")
    binding, received_at, reports = context
    if (binding.igreja_id, binding.conversation_id, binding.person_id) != (
        igreja_id, conversation_id, person_id,
    ):
        raise LiteralSimRejected("NO_CURRENT_SUMMARY")

    # An exact replay must use the original code and let the existing
    # application verify the committed effect. Never select a newer summary.
    replay = [report for report in reports if report.replay_of_inbound == inbound_id]
    if replay:
        reports = tuple(replay)

    eligible = [
        report for report in reports
        if report.task.kind is TaskKind.REPORT
        and report.replay_of_inbound in (None, inbound_id)
        and decide(
            report.task,
            binding=binding,
            summary_message_id=report.task.summary_message_id,
            text=text,
            received_at=received_at,
            now=now,
            authorized=True,
            terminal=Decision.RECEIPT if replay else None,
        ) in {Decision.EXECUTE, Decision.RECEIPT}
    ]
    if len(eligible) > 1:
        raise LiteralSimRejected("USE_REPORT_CODE")
    if not eligible or eligible[0].meeting_id != meeting_id:
        raise LiteralSimRejected("NO_CURRENT_SUMMARY")
    try:
        return cell_report_confirmation_command(eligible[0].workflow)
    except CellReportWorkflowError:
        raise LiteralSimRejected("NO_CURRENT_SUMMARY") from None
