"""Offline policy for a delivered WhatsApp task summary."""
from dataclasses import dataclass
from datetime import datetime
from enum import StrEnum
from uuid import UUID

_COMMAND_CASE = str.maketrans("simnãao", "SIMNÃAO")


@dataclass(frozen=True)
class ConversationBinding:
    igreja_id: UUID
    conversation_id: UUID
    account_id: UUID
    person_id: UUID
    verification_id: UUID


class TaskKind(StrEnum):
    REPORT = "report"
    AGENDA = "agenda"
    PRAYER = "prayer"


@dataclass(frozen=True)
class DeliveredTask:
    proposal_id: UUID
    binding: ConversationBinding
    kind: TaskKind
    summary_message_id: UUID
    delivered_at: datetime
    expires_at: datetime


class Decision(StrEnum):
    IGNORE = "ignore"
    DENIED = "denied"
    EXPIRED = "expired"
    REFUSED = "refused"
    EXECUTE = "execute"
    RECEIPT = "receipt"


def decide(
    task: DeliveredTask,
    *,
    binding: ConversationBinding,
    summary_message_id: UUID,
    text: str,
    received_at: datetime,
    now: datetime,
    authorized: bool,
    terminal: Decision | None = None,
) -> Decision:
    """Evaluate inside the caller's serialized transaction.

    Caller resolves a verified binding and exact delivered revision from persisted
    messages, checks target authorization, and commits effect and receipt together.
    A RECEIPT result permits returning the existing opaque receipt only.
    """
    if binding != task.binding or summary_message_id != task.summary_message_id:
        return Decision.IGNORE
    command = text.strip().translate(_COMMAND_CASE)
    if command not in {"SIM", "NÃO", "NAO"}:
        return Decision.IGNORE
    times = (task.delivered_at, task.expires_at, received_at, now)
    if any(value.utcoffset() is None for value in times):
        return Decision.IGNORE
    if not task.delivered_at < received_at <= now:
        return Decision.IGNORE
    if authorized is not True:
        return Decision.DENIED
    if terminal is not None:
        if terminal == Decision.RECEIPT and command == "SIM":
            return Decision.RECEIPT
        return Decision.IGNORE
    if now >= task.expires_at:
        return Decision.EXPIRED
    if command != "SIM":
        return Decision.REFUSED
    return Decision.EXECUTE
