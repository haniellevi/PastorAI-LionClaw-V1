"""WhatsApp router — official-number connection and inbound webhook.

Endpoints:
  - GET  /whatsapp/connection   current numero / status / ultima_sync (admin)
  - POST /whatsapp/connection   connect|reconnect|disconnect -> {status, qr} (admin)
  - POST /whatsapp/webhook      Evolution inbound events (signature-gated)

A single official number per igreja is enforced by the UNIQUE igreja_id on
whatsapp_connections (RF-07). Config screens are admin-only (delta-005), so the
authenticated endpoints require the `admin` role. The webhook is public but
gated by a shared-secret token (query `?token=` / HMAC) instead of Clerk auth
(SPEC 3.3). Connecting an instance also registers this webhook on it, so a
number paired via the panel QR forwards messages without a manual step.
"""

from __future__ import annotations

import datetime as dt
import json
import logging
import uuid
from functools import lru_cache

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, status
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.config import get_settings
from app.db.models import WhatsappConnection
from app.db.session import get_db
from app.deps import CurrentUser, require_role
from app.services.evolution import (
    EvolutionClient,
    EvolutionError,
    get_evolution_client,
    verify_shared_secret,
    verify_webhook_signature,
)
from app.services.whatsapp_identity import find_ministerial_conflicts
from app.workers.queue_worker import WebhookQueue

logger = logging.getLogger("pastorai.whatsapp")

router = APIRouter(prefix="/whatsapp", tags=["whatsapp"])

# Evolution messages.upsert payloads contain metadata; media bytes are fetched
# separately by the worker. A hard cap prevents an unauthenticated caller from
# making the API buffer an arbitrarily large body.
MAX_WEBHOOK_BODY_BYTES = 1024 * 1024


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------
class ConnectionStatusOut(BaseModel):
    gerenciamentoDisponivel: bool = False
    numero: str | None = None
    status: str  # online | offline | reconectando
    ultimaSync: str | None = None  # noqa: N815 - external contract camelCase


class ConnectRequest(BaseModel):
    action: str  # connect | reconnect | disconnect
    numero: str | None = None  # optional: pair via numeric code for this number


class ConnectResponse(BaseModel):
    status: str
    qr: str | None = None
    pairingCode: str | None = None  # noqa: N815 - external contract camelCase


# ---------------------------------------------------------------------------
# Dependencies
# ---------------------------------------------------------------------------
@lru_cache(maxsize=1)
def get_webhook_queue() -> WebhookQueue:
    """Return the process-shared, thread-safe Redis-backed webhook queue."""
    return WebhookQueue()


def _instance_name(igreja_id: str) -> str:
    """Deterministic Evolution instance name for an igreja (1 per tenant)."""
    return f"igreja-{igreja_id}"


def _clean_numero(raw: str | None) -> str | None:
    """Keep only the digits of a phone number, or None when implausible.

    Evolution needs a full number (country code + DDD + line) to mint a numeric
    pairing code; anything shorter than a DDI+number is treated as absent so we
    never hand the API garbage.
    """
    if not raw:
        return None
    digits = "".join(c for c in raw if c.isdigit())
    return digits if 10 <= len(digits) <= 15 else None


# ---------------------------------------------------------------------------
# Authenticated connection management (admin only)
# ---------------------------------------------------------------------------
@router.get("/connection", response_model=ConnectionStatusOut)
def get_connection(
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_role(["admin"])),
    evolution: EvolutionClient = Depends(get_evolution_client),
) -> ConnectionStatusOut:
    """Return the igreja's official number, status and last sync.

    Refreshes the live state + paired number from Evolution when an instance
    exists. The number is unknown at QR time and only appears after the device
    pairs, so a pure DB read would never show it (the connect response carries
    no number). Best-effort: when Evolution is unreachable or unconfigured the
    stored values are returned. Values are captured into locals before any
    commit so no attribute reload runs outside the tenant context.

    M7B-W1.2: se o número pareado (só conhecido aqui, no fluxo QR) pertence a uma
    pessoa com vínculo ministerial, FALHA FECHADO — desconecta a instância, não
    persiste o número e devolve 409 acionável (o número oficial não pode
    permanecer conectado se é de pastor/líder/membro).
    """

    conn = db.execute(
        select(WhatsappConnection).where(
            WhatsappConnection.igreja_id == uuid.UUID(current_user.igreja_id)
        )
    ).scalar_one_or_none()

    if conn is None:
        return ConnectionStatusOut(
            numero=None, status="offline", ultimaSync=None,
            gerenciamentoDisponivel=get_settings().whatsapp_connection_enabled,
        )

    numero = conn.numero
    status_val = conn.status or "offline"
    ultima = conn.ultima_sync

    if conn.instance:
        try:
            live = evolution.fetch_status(conn.instance)
        except EvolutionError:
            live = None
        if live is not None:
            changed = False
            if live.status and live.status != conn.status:
                conn.status = status_val = live.status
                changed = True
            if live.numero and live.numero != conn.numero:
                # M7B-W1.2: no fluxo QR o número só é conhecido AQUI (após o
                # pareamento), tarde demais para o guard pré-autorização de
                # post_connection. Checa o conflito ANTES de persistir o número
                # (o SET LOCAL da RLS reverte no commit).
                conflitos = find_ministerial_conflicts(
                    db,
                    igreja_id=uuid.UUID(current_user.igreja_id),
                    numero=live.numero,
                )
                if conflitos:
                    # FALHA FECHADO: o número oficial não pode PERMANECER conectado
                    # se pertence a pastor/líder/membro. Desconecta a instância, NÃO
                    # persiste o número conflitante, deixa o estado local offline e
                    # devolve 409 acionável (não só log) — a UI/admin resolve os
                    # vínculos e reconecta. disconnect() é best-effort: mesmo que a
                    # Evolution falhe, o estado local já fica coerente/offline.
                    try:
                        evolution.disconnect(conn.instance)
                    except EvolutionError:
                        logger.warning(
                            "Falha ao desconectar instância conflitante (%s); "
                            "estado local marcado offline mesmo assim",
                            conn.instance,
                        )
                    conn.numero = None
                    conn.status = "offline"
                    conn.ultima_sync = dt.datetime.now(dt.timezone.utc)
                    db.commit()
                    logger.warning(
                        "Número WhatsApp pareado tem vínculo ministerial (%s) — "
                        "instância desconectada, número não persistido.",
                        [c.get("vinculos") for c in conflitos],
                    )
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail={
                            "error": "whatsapp_conflito_ministerial",
                            "message": (
                                "O número pareado pertence a uma pessoa com vínculo "
                                "ministerial (pastor, líder ou membro de célula) e foi "
                                "desconectado. Resolva os vínculos antes de conectar o "
                                "WhatsApp oficial."
                            ),
                            "conflitos": conflitos,
                        },
                    )
                conn.numero = numero = live.numero
                changed = True
            if changed:
                ultima = conn.ultima_sync = dt.datetime.now(dt.timezone.utc)
                db.commit()

    return ConnectionStatusOut(
        gerenciamentoDisponivel=get_settings().whatsapp_connection_enabled,
        numero=numero,
        status=status_val,
        ultimaSync=ultima.isoformat() if ultima else None,
    )


def _require_connection_management() -> None:
    if not get_settings().whatsapp_connection_enabled:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Alterações na conexão do WhatsApp estão desativadas.",
        )


@router.post("/connection", response_model=ConnectResponse)
def post_connection(
    payload: ConnectRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_role(["admin"])),
    evolution: EvolutionClient = Depends(get_evolution_client),
) -> ConnectResponse:
    """Connect or reconnect the official number, returning a QR + status.

    Keeps a single connection row per igreja (RF-07). The status is persisted so
    the UI reflects drops/reconnects without a reload.
    """
    if payload.action not in ("connect", "reconnect", "disconnect"):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="action deve ser 'connect', 'reconnect' ou 'disconnect'",
        )

    igreja_uuid = uuid.UUID(current_user.igreja_id)

    conn = db.execute(
        select(WhatsappConnection)
        .where(WhatsappConnection.igreja_id == igreja_uuid)
        .with_for_update()
    ).scalar_one_or_none()

    # Disconnect: log out the paired device but keep the row so a later connect
    # reuses the same instance (RF-07). No-op when the igreja never connected.
    if payload.action == "disconnect":
        if conn is None or not conn.instance:
            return ConnectResponse(status="offline", qr=None)
        _require_connection_management()
        try:
            result = evolution.disconnect(conn.instance)
        except EvolutionError as exc:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)
            ) from exc
        conn.status = result.status
        conn.numero = None
        conn.ultima_sync = dt.datetime.now(dt.timezone.utc)
        db.commit()
        return ConnectResponse(status=result.status, qr=None)

    # Um número explícito no payload significa "parear por código". Missão
    # M7B-W1.2: antes de AUTORIZAR, normaliza o número e bloqueia se ele já
    # pertence a uma pessoa com vínculo ministerial (pastor, líder de célula ou
    # membro de célula) — o número oficial de atendimento não participa da
    # jornada. Só dá pra checar no fluxo de CÓDIGO (número no payload); no fluxo
    # QR o número só aparece após o pareamento (get_connection). Sem mutação: 409
    # acionável com a lista de vínculos que precisam ser resolvidos primeiro.
    numero = _clean_numero(payload.numero)
    if numero:
        conflitos = find_ministerial_conflicts(
            db, igreja_id=igreja_uuid, numero=numero
        )
        if conflitos:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "error": "whatsapp_conflito_ministerial",
                    "message": (
                        "Este número já pertence a uma pessoa com vínculo "
                        "ministerial (pastor, líder ou membro de célula). "
                        "Resolva os vínculos antes de conectar o WhatsApp oficial."
                    ),
                    "conflitos": conflitos,
                },
            )

    # Reuse the igreja's existing instance when present (it may have been
    # provisioned out-of-band, e.g. an already-connected number); only mint a
    # deterministic name when creating the connection for the first time.
    instance = (
        conn.instance
        if conn is not None and conn.instance
        else _instance_name(current_user.igreja_id)
    )

    _require_connection_management()
    if conn is None:
        conn = WhatsappConnection(igreja_id=igreja_uuid, instance=instance)
        db.add(conn)
        try:
            db.flush()
        except IntegrityError as exc:
            # Another request already created the (unique) connection (RF-07).
            db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Já existe um número conectado para esta igreja",
            ) from exc

    # Evolution v2.1.1 IGNORA o número quando a instância já está em "connecting"
    # (devolve só o QR atual, sem pairingCode); por isso o pedido de código SEMPRE
    # passa por reconnect — que dá um restart best-effort para resetar a sessão
    # antes do connect com número. O caminho QR nunca envia número (nem reaproveita
    # o salvo), senão "Gerar novo QR" viraria pedido de código sem o admin querer.
    # (``numero`` já normalizado acima, junto do guard de conflito ministerial.)
    try:
        if numero:
            result = evolution.reconnect(instance, numero=numero)
        elif payload.action == "connect":
            result = evolution.connect(instance)
        else:
            result = evolution.reconnect(instance)
    except EvolutionError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)
        ) from exc

    conn.status = result.status
    conn.instance = instance
    conn.ultima_sync = dt.datetime.now(dt.timezone.utc)
    if result.numero:
        conn.numero = result.numero
    db.commit()

    return ConnectResponse(
        status=result.status, qr=result.qr, pairingCode=result.pairing_code
    )


# ---------------------------------------------------------------------------
# Inbound webhook (signature-gated, no Clerk auth)
# ---------------------------------------------------------------------------
@router.post("/webhook", status_code=status.HTTP_202_ACCEPTED)
async def webhook(
    request: Request,
    x_evolution_signature: str | None = Header(default=None),
    x_hub_signature_256: str | None = Header(default=None),
    x_webhook_token: str | None = Header(default=None),
    token: str | None = Query(default=None),
    queue: WebhookQueue = Depends(get_webhook_queue),
) -> dict[str, str]:
    """Authenticate and enqueue the event for the worker.

    Evolution API v2 self-hosted neither HMAC-signs its webhooks nor supports
    custom headers (header support exists only on the Cloud edition), so the
    primary authentication is a static shared-secret carried in the webhook URL
    query string (`?token=...`) — Evolution preserves query params on the
    configured global/instance webhook URL. The request is accepted when ANY of
    the following matches, all compared in constant time:
      - a valid HMAC signature (GitHub-style, future-proofing / Cloud edition);
      - a matching `x-webhook-token` header (Cloud edition / reverse proxy);
      - a matching `?token=` query param (Evolution v2 self-hosted — the path
        actually used by this deploy).
    Oversized requests are rejected before authentication/body parsing when
    Content-Length is available. Other unauthenticated requests are rejected
    with 401 before JSON parsing. Accepted events are queued and processed
    asynchronously (RNF-17).
    """
    content_length = request.headers.get("content-length")
    if content_length is not None:
        try:
            declared_size = int(content_length)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Content-Length inválido",
            ) from exc
        if declared_size < 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Content-Length inválido",
            )
        if declared_size > MAX_WEBHOOK_BODY_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                detail="Payload do webhook excede o limite permitido",
            )

    # Read incrementally so a missing/dishonest Content-Length cannot make
    # Starlette buffer an unbounded chunked request before we inspect its size.
    chunks: list[bytes] = []
    received_size = 0
    async for chunk in request.stream():
        received_size += len(chunk)
        if received_size > MAX_WEBHOOK_BODY_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                detail="Payload do webhook excede o limite permitido",
            )
        chunks.append(chunk)
    raw = b"".join(chunks)
    secret = get_settings().evolution_webhook_secret
    signature = x_evolution_signature or x_hub_signature_256

    if not (
        verify_webhook_signature(secret, raw, signature)
        or verify_shared_secret(secret, x_webhook_token)
        or verify_shared_secret(secret, token)
    ):
        logger.warning("Rejected webhook with invalid signature/token")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Assinatura do webhook inválida",
        )

    try:
        payload = json.loads(raw)
    except (ValueError, TypeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Payload do webhook inválido",
        ) from exc

    try:
        # redis-py is synchronous. Keep its connect/socket waits off the ASGI
        # event loop while preserving a simple sync queue API for the worker.
        await run_in_threadpool(queue.enqueue, payload)
    except Exception as exc:  # noqa: BLE001 - surface as retryable to provider
        logger.exception("Failed to enqueue webhook payload")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Fila indisponível, tente novamente",
        ) from exc

    return {"status": "queued"}
