"""CAP55b — chave de ativação e regras do convite de fonovisita (aceite em 24h).

A chave nasce FECHADA. Ela só abre com um marco de continuidade válido
(``CONSOLIDACAO_CONVITES_ATIVO_DESDE``): ISO-8601 com fuso, não no futuro e,
quando há fechamento registrado (``CONSOLIDACAO_CONVITES_ULTIMO_FECHAMENTO``),
estritamente posterior a ele. Qualquer valor ausente ou inválido mantém a chave
fechada. Convite criado antes do marco nunca promove ninguém: vira ``obsoleta``.

Ordem de travas em toda escrita: consolidação (FOR UPDATE) → convite.
"""

from __future__ import annotations

import datetime as dt
import uuid

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db.models import Consolidacao, ConsolidacaoConvite

PRAZO_ACEITE = dt.timedelta(hours=24)
STATUS_PENDENTE = "atribuida"


def _parse_aware(value: str | None) -> dt.datetime | None:
    raw = (value or "").strip()
    if not raw:
        return None
    try:
        parsed = dt.datetime.fromisoformat(raw)
    except ValueError:
        return None
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        return None
    return parsed


def resolve_marco(
    ativo_desde: str | None,
    ultimo_fechamento: str | None,
    *,
    now: dt.datetime,
) -> dt.datetime | None:
    """Marco válido ou ``None`` (chave fechada). Falha sempre fechada."""

    marco = _parse_aware(ativo_desde)
    if marco is None or marco > now:
        return None
    if (ultimo_fechamento or "").strip():
        fechamento = _parse_aware(ultimo_fechamento)
        if fechamento is None or marco <= fechamento:
            return None
    return marco


def current_convites_marco(now: dt.datetime | None = None) -> dt.datetime | None:
    settings = get_settings()
    return resolve_marco(
        settings.consolidacao_convites_ativo_desde,
        settings.consolidacao_convites_ultimo_fechamento,
        now=now or dt.datetime.now(dt.UTC),
    )


def db_now(db: Session) -> dt.datetime:
    """Hora do banco (relógio único para prazo, vencimento e encerramento)."""

    return db.execute(select(func.clock_timestamp())).scalar_one()


def consolidacao_fechada(consolidacao: Consolidacao) -> bool:
    return bool(consolidacao.concluida) or consolidacao.abandonada_em is not None


def projected_status(
    convite: ConsolidacaoConvite,
    *,
    consolidacao: Consolidacao,
    marco: dt.datetime,
    now: dt.datetime,
) -> str:
    """Estado real do convite sem gravar nada (usado pelo GET e pelas escritas).

    Estado final é devolvido como está. Pendente vira ``obsoleta`` quando é
    anterior ao marco, a consolidação foi encerrada ou o responsável mudou
    desde o convite; senão ``expirada`` quando o prazo passou.
    """

    if convite.status != STATUS_PENDENTE:
        return convite.status
    if convite.criada_em < marco:
        return "obsoleta"
    if consolidacao_fechada(consolidacao):
        return "obsoleta"
    if consolidacao.responsavel_id != convite.responsavel_anterior_id:
        return "obsoleta"
    if now >= convite.prazo_aceite:
        return "expirada"
    return STATUS_PENDENTE


def close_pending(
    db: Session, convite: ConsolidacaoConvite, status: str
) -> ConsolidacaoConvite:
    """Grava um estado final num convite pendente (hora do banco)."""

    convite.status = status
    convite.encerrado_em = func.clock_timestamp()
    db.flush()
    db.refresh(convite)
    return convite


def obsolete_pending_for_consolidacao(
    db: Session, *, igreja_id: uuid.UUID, consolidacao_id: uuid.UUID
) -> None:
    """Atribuição direta (chave aberta): encerra o convite pendente da MESMA
    consolidação como ``obsoleta``, mesmo que o responsável não mude."""

    db.execute(
        update(ConsolidacaoConvite)
        .where(
            ConsolidacaoConvite.igreja_id == igreja_id,
            ConsolidacaoConvite.consolidacao_id == consolidacao_id,
            ConsolidacaoConvite.status == STATUS_PENDENTE,
        )
        .values(status="obsoleta", encerrado_em=func.clock_timestamp())
        .execution_options(synchronize_session=False)
    )
