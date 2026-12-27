"""Tenant-scoped counts from the existing AI usage ledger."""

from datetime import UTC, datetime, timedelta
from uuid import UUID

from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.db.models import AiUsageLog


class ChurchAiUsage(BaseModel):
    registros: int
    tokensEntrada: int
    tokensSaida: int


def church_ai_usage(db: Session, igreja_id: UUID) -> ChurchAiUsage:
    end = datetime.now(UTC)
    registros, entrada, saida = db.execute(
        select(
            func.count(AiUsageLog.id),
            func.coalesce(func.sum(AiUsageLog.tokens_in), 0),
            func.coalesce(func.sum(AiUsageLog.tokens_out), 0),
        ).where(
            AiUsageLog.igreja_id == igreja_id,
            AiUsageLog.created_at >= end - timedelta(days=7),
            AiUsageLog.created_at < end,
        )
    ).one()
    return ChurchAiUsage(registros=registros, tokensEntrada=entrada, tokensSaida=saida)
