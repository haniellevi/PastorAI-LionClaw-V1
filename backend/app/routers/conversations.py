"""Conversations router — inbox listing and IA/human handoff (US-11..US-13).

Endpoints:
  - GET  /conversations                list the tenant's conversations
  - GET  /conversations/agent-status   safe global agent status for the inbox
  - POST /conversations/{id}/handoff   switch control between IA and human
  - GET  /conversations/{id}/messages  conversation history (oldest first)
  - POST /conversations/{id}/messages  send a human reply to the contact (WhatsApp)

Access (US-11/B3): the inbox screen is gated by require_screen("inbox"). Only
the fixed INBOX_ROLES can hold it (admin implicit); the #permissoes matrix may
remove it from one of them but never grants it to another role. Others: 403.

Handoff concurrency (US-12): the conversation row is locked FOR UPDATE; if a
human already assumed it, a second "assume" returns 409 carrying the real
`assumido_por` so the UI reflects who actually holds it.
"""

from __future__ import annotations

import base64
import binascii
import datetime as dt
import logging
import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import case, desc, func, or_, select, tuple_
from sqlalchemy.orm import Session, aliased

from app.config import get_settings
from app.db.models import (
    AgentConfig,
    AppUser,
    ConsentRecord,
    Conversation,
    Message,
    Pessoa,
    UserRole,
    WhatsappConnection,
)
from app.db.session import get_db
from app.deps import CurrentUser, require_role, require_screen
from app.domain.agent_reply import AGENT_REPLY_CONFIRMED
from app.domain.consent import needs_reaccept
from app.domain.conversations import (
    can_access_inbox,
    has_full_inbox,
    media_snippet,
    resolve_handoff,
)
from app.middleware.body_limit import MAX_MEDIA_BASE64_CHARS
from app.routers._common import Page, PaginationParams
from app.services.evolution import (
    EvolutionClient,
    EvolutionError,
    get_evolution_client,
)
from app.services.conversation_handoff import fence_agent_replies_for_handoff
from app.services.outbound_guard import external_sends_allowed, log_suppressed
from app.services.storage import (
    MAX_MEDIA_BYTES,
    StorageError,
    SupabaseStorage,
    get_storage,
    kind_for_mime,
    mediatype_for_tipo,
)

logger = logging.getLogger("pastorai.conversations")

router = APIRouter(prefix="/conversations", tags=["conversations"])


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------
def _manual_delivery_blocked(
    pessoa_id: uuid.UUID | None,
    optout: bool | None,
    consentimento: bool | None,
    accepted_version: str | None,
    current_version: str | None,
) -> bool:
    """Allow only a linked contact with confirmed current legacy consent."""
    return not (
        pessoa_id is not None
        and optout is False
        and consentimento is True
        and bool(current_version)
        and not needs_reaccept(accepted_version, current_version)
    )


def _latest_manual_consent_version():
    """Latest dated legacy acceptance; ambiguous ordering is unconfirmed."""
    return (
        select(case(
            (func.count() == 1, func.max(ConsentRecord.termo_versao)),
            else_=None,
        ))
        .where(
            ConsentRecord.igreja_id == Pessoa.igreja_id,
            ConsentRecord.pessoa_id == Pessoa.id,
            ConsentRecord.aceite_em.is_not(None),
        )
        .group_by(ConsentRecord.aceite_em)
        .order_by(ConsentRecord.aceite_em.desc())
        .limit(1)
        .correlate(Pessoa)
        .scalar_subquery()
    )


class ConversationOut(BaseModel):
    id: str
    telefone: str
    pessoaId: str | None = None  # noqa: N815
    nome: str | None = None  # nome do contato (humaniza a lista/thread)
    estado: str | None = None
    ultimaMensagem: str | None = None  # noqa: N815
    naoLidas: int  # noqa: N815
    assumidoPor: str | None = None  # noqa: N815
    assumidoPorNome: str | None = None  # noqa: N815 - nome de quem assumiu (humano)
    assumidoEm: str | None = None  # noqa: N815
    esperaDesde: str | None = None  # noqa: N815
    atualizadoEm: str | None = None  # noqa: N815 - hora da última atividade (lista)
    tipo: str | None = None  # tipo da pessoa vinculada (marca discreta no chat)
    semInteresse: bool = False  # noqa: N815 - CSIM da pessoa vinculada
    envioBloqueado: bool = True  # noqa: N815

    @classmethod
    def from_model(
        cls,
        c: Conversation,
        nome: str | None = None,
        assumido_por_nome: str | None = None,
        tipo: str | None = None,
        sem_interesse: bool = False,
        optout: bool | None = None,
        consentimento: bool | None = None,
        accepted_version: str | None = None,
        current_version: str | None = None,
    ) -> "ConversationOut":
        return cls(
            id=str(c.id),
            telefone=c.telefone,
            pessoaId=str(c.pessoa_id) if c.pessoa_id else None,
            nome=nome,
            estado=c.estado,
            ultimaMensagem=c.ultima_mensagem,
            naoLidas=c.nao_lidas or 0,
            assumidoPor=str(c.assumido_por) if c.assumido_por else None,
            assumidoPorNome=assumido_por_nome,
            assumidoEm=c.assumido_em.isoformat() if c.assumido_em else None,
            esperaDesde=c.espera_desde.isoformat() if c.espera_desde else None,
            atualizadoEm=c.updated_at.isoformat() if c.updated_at else None,
            tipo=tipo,
            semInteresse=bool(sem_interesse),
            envioBloqueado=_manual_delivery_blocked(
                c.pessoa_id, optout, consentimento, accepted_version, current_version,
            ),
        )


class HandoffRequest(BaseModel):
    to: Literal["human", "ia"]


class HandoffResponse(BaseModel):
    estado: str
    assumidoPor: str | None = None  # noqa: N815


class MessageOut(BaseModel):
    """A single message in a conversation thread."""

    id: str
    direcao: str  # in | out
    autor: str  # contato | ia | humano
    autorNome: str | None = None  # noqa: N815 - quem respondeu (humano)
    tipo: str = "texto"  # texto | imagem | arquivo | audio
    texto: str | None = None
    mediaUrl: str | None = None  # noqa: N815 - URL assinada de curta duração
    mediaMime: str | None = None  # noqa: N815
    mediaNome: str | None = None  # noqa: N815
    criadoEm: str  # noqa: N815 - external contract camelCase

    @classmethod
    def from_model(cls, m: Message, media_url: str | None = None) -> "MessageOut":
        return cls(
            id=str(m.id),
            direcao=m.direcao,
            autor=m.autor,
            autorNome=m.autor_nome,
            tipo=m.tipo or "texto",
            texto=m.texto,
            mediaUrl=media_url,
            mediaMime=m.media_mime,
            mediaNome=m.media_nome,
            criadoEm=m.criado_em.isoformat() if m.criado_em else "",
        )


class SendMessageRequest(BaseModel):
    texto: str = Field(min_length=1, max_length=4096)

    @field_validator("texto")
    @classmethod
    def _texto(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Mensagem vazia")
        return value


class SendMediaRequest(BaseModel):
    """Upload de mídia (imagem/arquivo) como base64 — Etapa 2 do chat.

    O painel lê o arquivo (FileReader) e envia o base64 puro (sem o prefixo
    `data:`). Evita a dependência `python-multipart` e reaproveita o base64 como
    transporte direto para a Evolution.
    """

    mime: str = Field(min_length=1, max_length=255)
    base64: str = Field(min_length=1, max_length=MAX_MEDIA_BASE64_CHARS)
    nome: str | None = Field(default=None, max_length=255)
    caption: str | None = Field(default=None, max_length=4096)

    @field_validator("caption")
    @classmethod
    def _caption(cls, value: str | None) -> str | None:
        if value is None:
            return None
        value = value.strip()
        return value or None


class TransferRequest(BaseModel):
    """Transferir a conversa para outro membro com acesso ao inbox."""

    toUserId: str = Field(min_length=1)  # noqa: N815

    @field_validator("toUserId")
    @classmethod
    def _to_user(cls, value: str) -> str:
        try:
            uuid.UUID(value)
        except ValueError as exc:
            raise ValueError("toUserId inválido") from exc
        return value


class TransferResponse(BaseModel):
    estado: str
    assumidoPor: str | None = None  # noqa: N815
    assumidoPorNome: str | None = None  # noqa: N815


class PhotoResponse(BaseModel):
    """Foto de perfil do contato (URL do CDN do WhatsApp) — pode ser None."""

    url: str | None = None


class InboxAgentStatusOut(BaseModel):
    """Minimal runtime flag for honest Inbox labels, without agent instructions."""

    respostaManualDisponivel: bool | None = Field(default=None, exclude_if=lambda value: value is None)

    configured: bool
    ativo: bool
    pausedByChurch: bool  # noqa: N815


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------
@router.get("", response_model=Page[ConversationOut])
def list_conversations(
    pagination: PaginationParams = Depends(),
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_screen("inbox")),
) -> Page[ConversationOut]:
    """List tenant conversations (estado, última mensagem, não lidas, fila).

    Visibilidade (#5): admin/pastor veem TODAS as conversas do tenant; os demais
    papéis com acesso ("responsáveis") veem só as atribuídas a si (assumido_por).
    """

    # Filtro de visibilidade: responsável só enxerga as suas (assumido_por = ele).
    restrict = None
    if not has_full_inbox(current_user.roles):
        restrict = Conversation.assumido_por == uuid.UUID(current_user.app_user_id)

    holder = aliased(AppUser)
    count_q = select(func.count()).select_from(Conversation)
    if restrict is not None:
        count_q = count_q.where(restrict)
    total = db.execute(count_q).scalar_one()

    rows_q = (
        select(
            Conversation,
            Pessoa.nome,
            holder.nome,
            holder.chat_nome,
            Pessoa.tipo,
            Pessoa.sem_interesse,
            case(
                (Pessoa.igreja_id == Conversation.igreja_id, Pessoa.optout),
                else_=None,
            ).label("optout"),
            case(
                (Pessoa.igreja_id == Conversation.igreja_id, Pessoa.consentimento),
                else_=None,
            ).label("consentimento"),
            case(
                (Pessoa.igreja_id == Conversation.igreja_id, _latest_manual_consent_version()),
                else_=None,
            ).label("accepted_version"),
        )
        # Nome do contato vinculado (humaniza a UI); LEFT JOIN preserva
        # conversas sem pessoa vinculada (nome fica None -> front usa telefone).
        .outerjoin(Pessoa, Pessoa.id == Conversation.pessoa_id)
        # Nome de quem assumiu (humano), p/ exibir "em atendimento por X".
        .outerjoin(holder, holder.id == Conversation.assumido_por)
    )
    if restrict is not None:
        rows_q = rows_q.where(restrict)
    rows = db.execute(
        rows_q
        # CSIM/Fora da igreja sempre por último (Missão 7B-3); dentro de cada
        # grupo, fila humana primeiro (espera_desde set), depois mais recente.
        # coalesce cobre conversa sem pessoa vinculada (NULL não é empurrado).
        .order_by(
            func.coalesce(Pessoa.sem_interesse, False).asc(),
            Conversation.espera_desde.asc().nulls_last(),
            desc(Conversation.updated_at),
        )
        .offset(pagination.offset)
        .limit(pagination.limit)
    ).all()

    current_version = get_settings().agent_term_version
    return Page[ConversationOut](
        items=[
            ConversationOut.from_model(
                c,
                nome=nome,
                assumido_por_nome=(holder_chat or holder_nome),
                tipo=tipo,
                sem_interesse=sem_interesse,
                optout=optout,
                consentimento=consentimento,
                accepted_version=accepted_version,
                current_version=current_version,
            )
            for (c, nome, holder_nome, holder_chat, tipo, sem_interesse,
                 optout, consentimento, accepted_version) in rows
        ],
        page=pagination.page,
        pageSize=pagination.page_size,
        total=int(total),
    )


@router.get("/agent-status", response_model=InboxAgentStatusOut, response_model_exclude_none=True)
def get_inbox_agent_status(
    include_manual_reply: bool = False,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_screen("inbox")),
) -> InboxAgentStatusOut:
    """Expose only whether an explicit church config pauses the agent.

    The Inbox is available to non-admin care roles, so this endpoint must not
    reuse the full admin-only agent config response, which also carries prompts
    and tool access. Missing config remains ``configured=false`` instead of
    inventing an activation state that differs from the current runtime.
    """
    igreja_id = uuid.UUID(current_user.igreja_id)
    config = db.execute(
        select(AgentConfig).where(AgentConfig.igreja_id == igreja_id)
    ).scalar_one_or_none()
    settings = get_settings()
    return InboxAgentStatusOut(
        respostaManualDisponivel=(
            settings.whatsapp_manual_reply_enabled and settings.whatsapp_piloto(igreja_id)
            if include_manual_reply else None
        ),
        configured=config is not None,
        ativo=bool(config and config.ativo),
        pausedByChurch=bool(config is not None and not config.ativo),
    )


@router.post("/{conversation_id}/handoff", response_model=HandoffResponse)
def handoff(
    conversation_id: str,
    payload: HandoffRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_screen("inbox")),
) -> HandoffResponse:
    """Switch a conversation between IA and human control (US-12/US-13)."""

    target = resolve_handoff(payload.to)
    conv = _get_conversation_for_update(db, conversation_id)
    _authorize_conversation_view(conv, current_user)

    current_holder = str(conv.assumido_por) if conv.assumido_por else None

    if target.assumes:
        # Concurrency guard: someone else already holds this conversation.
        if conv.estado == "humano" and current_holder not in (
            None,
            current_user.app_user_id,
        ):
            raise _conflict(conv)

        conv.estado = target.estado
        conv.assumido_por = uuid.UUID(current_user.app_user_id)
        conv.assumido_em = dt.datetime.now(dt.timezone.utc)
        # Leaving the waiting queue once a human takes over.
        conv.espera_desde = None
        fence_agent_replies_for_handoff(
            db,
            igreja_id=conv.igreja_id,
            conversation_id=conv.id,
        )
    else:  # release back to IA
        conv.estado = target.estado
        conv.assumido_por = None
        conv.assumido_em = None
        conv.espera_desde = None

    db.flush()
    db.refresh(conv)
    db.commit()

    return HandoffResponse(
        estado=conv.estado or target.estado,
        assumidoPor=str(conv.assumido_por) if conv.assumido_por else None,
    )


@router.post("/{conversation_id}/read", status_code=status.HTTP_204_NO_CONTENT)
def mark_read(
    conversation_id: str,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_screen("inbox")),
) -> Response:
    """Zera o contador de não lidas quando o atendente abre a conversa (US-13)."""
    conv = _get_conversation(db, conversation_id)
    _authorize_conversation_view(conv, current_user)
    if conv.nao_lidas:
        conv.nao_lidas = 0
        db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{conversation_id}/transfer", response_model=TransferResponse)
def transfer_conversation(
    conversation_id: str,
    payload: TransferRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_screen("inbox")),
) -> TransferResponse:
    """Transferir o atendimento humano para outro membro com acesso ao inbox.

    Quem pode transferir: o **admin** (qualquer conversa) ou o **detentor atual**
    de uma conversa já sob controle humano (o responsável, visão restrita, só vê
    e só transfere as suas — garantido por _authorize_conversation_view). O
    destino precisa ser usuário do tenant com acesso ao inbox (admin/pastor/líder
    G12/consolidação/célula/operador) — caso contrário 422. A conversa passa ao
    controle humano do destino (sai da fila de espera).
    """
    conv = _get_conversation_for_update(db, conversation_id)
    _authorize_conversation_view(conv, current_user)

    holder = str(conv.assumido_por) if conv.assumido_por else None
    if not current_user.has_role("admin"):
        # Não-admin só transfere o que ele mesmo está atendendo (o responsável já
        # foi barrado por _authorize_conversation_view se não for dele).
        if conv.estado != "humano" or holder != current_user.app_user_id:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Assuma o atendimento antes de transferir.",
            )

    igreja_id = uuid.UUID(current_user.igreja_id)
    target_id = uuid.UUID(payload.toUserId)
    target = db.execute(
        select(AppUser).where(
            AppUser.id == target_id,
            AppUser.igreja_id == igreja_id,
            or_(AppUser.status.is_(None), AppUser.status == "ativo"),
        )
    ).scalar_one_or_none()
    if target is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Usuário de destino não encontrado",
        )
    target_roles = db.execute(
        select(UserRole.papel).where(
            UserRole.user_id == target_id,
            UserRole.igreja_id == igreja_id,
        )
    ).scalars().all()
    if not can_access_inbox(target_roles):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="O usuário escolhido não tem acesso ao inbox",
        )

    conv.estado = "humano"
    conv.assumido_por = target_id
    conv.assumido_em = dt.datetime.now(dt.timezone.utc)
    conv.espera_desde = None
    fence_agent_replies_for_handoff(
        db,
        igreja_id=conv.igreja_id,
        conversation_id=conv.id,
    )
    db.flush()
    db.commit()

    nome = target.chat_nome or target.nome
    return TransferResponse(
        estado="humano", assumidoPor=str(target_id), assumidoPorNome=nome
    )


@router.get("/{conversation_id}/photo", response_model=PhotoResponse)
def conversation_photo(
    conversation_id: str,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_screen("inbox")),
    evolution: EvolutionClient = Depends(get_evolution_client),
) -> PhotoResponse:
    """Foto de perfil do contato no WhatsApp (Etapa 4) — best-effort.

    Consulta a Evolution pelo número oficial da igreja. Sem conexão/instância, ou
    quando o contato não tem foto / a oculta por privacidade, retorna ``url=None``
    e a UI cai nas iniciais. O avatar nunca quebra o inbox.
    """
    conv = _get_conversation(db, conversation_id)
    _authorize_conversation_view(conv, current_user)

    conn = db.execute(
        select(WhatsappConnection).where(
            WhatsappConnection.igreja_id == uuid.UUID(current_user.igreja_id)
        )
    ).scalar_one_or_none()
    if conn is None or not conn.instance:
        return PhotoResponse(url=None)

    try:
        url = evolution.fetch_profile_picture_url(conn.instance, conv.telefone)
    except EvolutionError:
        url = None
    return PhotoResponse(url=url)


class MessagePage(Page[MessageOut]):
    nextBefore: str | None = None  # noqa: N815
    nextAfter: str | None = None  # noqa: N815
    hasMoreAfter: bool = False  # noqa: N815


class MediaUrlsOut(BaseModel):
    urls: dict[str, str]


def _history_cursor(message: Message) -> str:
    value = f"{message.criado_em.isoformat()}|{message.id}"
    return base64.urlsafe_b64encode(value.encode()).decode().rstrip("=")


def _parse_history_cursor(value: str) -> tuple[dt.datetime, uuid.UUID]:
    try:
        decoded = base64.b64decode(
            value + "=" * (-len(value) % 4), altchars=b"-_", validate=True,
        ).decode("utf-8")
        timestamp, item_id = decoded.split("|", 1)
        parsed = dt.datetime.fromisoformat(timestamp)
        if parsed.tzinfo is None:
            raise ValueError("timezone required")
        return parsed, uuid.UUID(item_id)
    except (ValueError, UnicodeError, binascii.Error) as exc:
        raise HTTPException(422, "Cursor de histórico inválido") from exc


@router.get("/{conversation_id}/messages", response_model=MessagePage)
def list_messages(
    conversation_id: str,
    pagination: PaginationParams = Depends(),
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_screen("inbox")),
    storage: SupabaseStorage = Depends(get_storage),
    latest: bool = False,
    include_media: Annotated[bool, Query(alias="includeMedia")] = True,
    before: Annotated[str | None, Query(min_length=1, max_length=160)] = None,
    after: Annotated[str | None, Query(min_length=1, max_length=160)] = None,
) -> MessagePage:
    """Return a conversation's message history, oldest first (US-13).

    Media messages carry a short-lived **signed URL** (`mediaUrl`) so the panel
    can render images/download files without the bucket ever being public. URLs
    are batch-signed in one call; a signing failure degrades to a placeholder.
    """
    conv = _get_conversation(db, conversation_id)
    _authorize_conversation_view(conv, current_user)
    if str(conv.igreja_id) != current_user.igreja_id:
        raise HTTPException(404, "Conversa não encontrada")
    if before and after:
        raise HTTPException(422, "Escolha somente um cursor de histórico")
    cursor = _parse_history_cursor(before or after) if before or after else None
    windowed = latest or before is not None or after is not None
    if windowed and pagination.page != 1:
        raise HTTPException(422, "Use o cursor para navegar pelo histórico")

    visible_message = or_(
        Message.agent_reply_state.is_(None),
        Message.agent_reply_state == AGENT_REPLY_CONFIRMED,
    )
    condition = (
        Message.conversation_id == conv.id,
        Message.igreja_id == uuid.UUID(current_user.igreja_id),
        visible_message,
    )
    total = db.execute(
        select(func.count())
        .select_from(Message)
        .where(*condition)
    ).scalar_one()
    statement = select(Message).where(*condition)
    if before:
        statement = statement.where(
            tuple_(Message.criado_em, Message.id) < cursor
        )
    elif after:
        statement = statement.where(
            tuple_(Message.criado_em, Message.id) > cursor
        )
    descending = (latest or before is not None) and after is None
    statement = statement.order_by(
        Message.criado_em.desc() if descending else Message.criado_em.asc(),
        Message.id.desc() if descending else Message.id.asc(),
    )
    if not windowed:
        statement = statement.offset(pagination.offset)
    rows = db.execute(statement.limit(pagination.limit + int(windowed))).scalars().all()
    has_more = windowed and len(rows) > pagination.limit
    rows = rows[:pagination.limit]
    if descending:
        rows.reverse()

    # Materialize the DTO and pointers while attributes are loaded. Session
    # close rolls back the readonly transaction and releases the connection;
    # no lazy ORM access or database lock spans a Storage HTTP call.
    next_before = _history_cursor(rows[0]) if rows and descending and has_more else None
    next_after = _history_cursor(rows[-1]) if rows else None
    items = [MessageOut.from_model(row) for row in rows]
    media = [(item, row.media_path) for item, row in zip(items, rows) if row.media_path]
    db.close()
    signed = storage.sign([path for _, path in media]) if include_media and media else {}
    for item, path in media:
        item.mediaUrl = signed.get(path)

    return MessagePage(
        items=items,
        page=pagination.page,
        pageSize=pagination.page_size,
        total=int(total),
        nextBefore=next_before,
        nextAfter=next_after,
        hasMoreAfter=bool(after and has_more),
    )


@router.get("/{conversation_id}/messages/media-urls", response_model=MediaUrlsOut)
def message_media_urls(
    conversation_id: str,
    ids: Annotated[str, Query(min_length=1, max_length=7400)],
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_screen("inbox")),
    storage: SupabaseStorage = Depends(get_storage),
) -> MediaUrlsOut:
    """Sign only visible messages in a currently authorized conversation."""
    values = ids.split(",")
    if len(values) > 200:
        raise HTTPException(422, "Solicite no máximo 200 mídias")
    try:
        message_ids = {uuid.UUID(value) for value in values}
    except ValueError as exc:
        raise HTTPException(422, "Identificador de mensagem inválido") from exc
    conv = _get_conversation(db, conversation_id)
    _authorize_conversation_view(conv, current_user)
    if str(conv.igreja_id) != current_user.igreja_id:
        raise HTTPException(404, "Conversa não encontrada")
    rows = db.execute(
        select(Message.id, Message.media_path).where(
            Message.id.in_(message_ids), Message.conversation_id == conv.id,
            Message.igreja_id == uuid.UUID(current_user.igreja_id),
            or_(Message.agent_reply_state.is_(None),
                Message.agent_reply_state == AGENT_REPLY_CONFIRMED),
        )
    ).all()
    if {row.id for row in rows} != message_ids:
        raise HTTPException(404, "Mensagem não encontrada")
    pointers = [(str(row.id), row.media_path) for row in rows if row.media_path]
    db.close()
    signed = storage.sign([path for _, path in pointers]) if pointers else {}
    return MediaUrlsOut(urls={item_id: signed[path] for item_id, path in pointers if path in signed})


@router.post("/{conversation_id}/messages", response_model=MessageOut)
def send_message(
    conversation_id: str,
    payload: SendMessageRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_screen("inbox")),
    evolution: EvolutionClient = Depends(get_evolution_client),
) -> MessageOut:
    """Send a human reply to the contact's WhatsApp (US-13).

    Requires the conversation to be under human control held by the caller
    (assume first) and the official number to be online. The message is
    dispatched via Evolution *before* being persisted, so a failed send (502)
    never leaves a phantom "sent" row in the thread.
    """
    conv = _get_conversation_for_update(db, conversation_id)
    if str(conv.igreja_id) != current_user.igreja_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Conversa não encontrada")
    _authorize_conversation_view(conv, current_user)

    # Composer gate: must hold the conversation under human control (mirrors the
    # inbox UI, which only enables the composer for the holder).
    holder = str(conv.assumido_por) if conv.assumido_por else None
    if conv.estado != "humano" or holder != current_user.app_user_id:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Assuma o atendimento antes de responder.",
        )

    _respect_manual_contact_preference(db, conv)

    conn = db.execute(
        select(WhatsappConnection).where(
            WhatsappConnection.igreja_id == uuid.UUID(current_user.igreja_id)
        )
    ).scalar_one_or_none()
    if conn is None or conn.status != "online" or not conn.instance:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="WhatsApp não está conectado. Conecte o número antes de responder.",
        )

    if not get_settings().whatsapp_manual_reply_enabled:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Envios externos ainda não habilitados.",
        )

    # Dispatch first; persist only on success (no phantom rows on failure). O
    # nome de quem responde vai PREFIXADO no texto do WhatsApp (o contato precisa
    # saber quem é); no banco guardamos o texto limpo + autor_nome.
    author = current_user.chat_nome or current_user.nome
    try:
        sent = evolution.send_text(
            conn.instance,
            conv.telefone,
            _author_caption(author, payload.texto),
            igreja_id=current_user.igreja_id,
        )
    except EvolutionError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)
        ) from exc
    if sent is False:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Envios externos ainda não habilitados.",
        )

    msg = Message(
        igreja_id=uuid.UUID(current_user.igreja_id),
        conversation_id=conv.id,
        direcao="out",
        autor="humano",
        autor_nome=author,
        enviado_por=uuid.UUID(current_user.app_user_id),
        texto=payload.texto,
    )
    db.add(msg)
    conv.ultima_mensagem = payload.texto
    conv.updated_at = dt.datetime.now(dt.timezone.utc)
    db.flush()
    db.refresh(msg)
    db.commit()

    return MessageOut.from_model(msg)


@router.post("/{conversation_id}/messages/media", response_model=MessageOut)
def send_media_message(
    conversation_id: str,
    payload: SendMediaRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_screen("inbox")),
    evolution: EvolutionClient = Depends(get_evolution_client),
    storage: SupabaseStorage = Depends(get_storage),
) -> MessageOut:
    """Send an image/file to the contact's WhatsApp (Etapa 2 do chat).

    Same gate as the text reply (US-13): the caller must hold the conversation
    under human control and the official number must be online. The bytes go to
    Storage and are dispatched via Evolution as base64; the row is persisted
    only after a successful send (no phantom "sent" media in the thread).
    """
    conv = _get_conversation_for_update(db, conversation_id)
    if str(conv.igreja_id) != current_user.igreja_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Conversa não encontrada")
    _authorize_conversation_view(conv, current_user)

    # Composer gate: mirror send_message (must hold the conversation).
    holder = str(conv.assumido_por) if conv.assumido_por else None
    if conv.estado != "humano" or holder != current_user.app_user_id:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Assuma o atendimento antes de responder.",
        )

    _respect_manual_contact_preference(db, conv)

    conn = db.execute(
        select(WhatsappConnection).where(
            WhatsappConnection.igreja_id == uuid.UUID(current_user.igreja_id)
        )
    ).scalar_one_or_none()
    if conn is None or conn.status != "online" or not conn.instance:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="WhatsApp não está conectado. Conecte o número antes de responder.",
        )

    try:
        raw = base64.b64decode(payload.base64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Mídia inválida (base64).",
        ) from exc
    if len(raw) > MAX_MEDIA_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail="Arquivo excede o limite de 16 MB.",
        )

    tipo = kind_for_mime(payload.mime)

    # O Storage também é um efeito externo. Com o gate fechado (geral ou por
    # pessoa), interrompa antes do upload; caso contrário a Evolution recusaria
    # o envio depois e o objeto ficaria órfão, sem Message apontando para ele.
    if (
        not external_sends_allowed()
        or not get_settings().allow_whatsapp_manual_reply
        or get_settings().whatsapp_destino(current_user.igreja_id, conv.telefone)
        is None
    ):
        log_suppressed("WhatsApp", "send_media_upload")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Envios externos ainda não habilitados.",
        )

    # Storage primeiro (ponteiro), depois despacho. Se o upload falhar, nada é
    # enviado; se o envio falhar, não persistimos linha "enviada" fantasma.
    try:
        stored = storage.upload(
            current_user.igreja_id, conv.id, raw, payload.mime, payload.nome
        )
    except StorageError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)
        ) from exc

    # O nome de quem responde vai PREFIXADO na legenda do WhatsApp (mesmo sem
    # legenda, envia o nome); no banco guardamos a legenda limpa + autor_nome.
    author = current_user.chat_nome or current_user.nome
    try:
        sent = evolution.send_media(
            conn.instance,
            conv.telefone,
            mediatype=mediatype_for_tipo(tipo),
            media_base64=payload.base64,
            mime=payload.mime,
            filename=payload.nome,
            caption=_author_caption(author, payload.caption),
            igreja_id=current_user.igreja_id,
        )
    except EvolutionError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)
        ) from exc
    if sent is False:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Envios externos ainda não habilitados.",
        )

    msg = Message(
        igreja_id=uuid.UUID(current_user.igreja_id),
        conversation_id=conv.id,
        direcao="out",
        autor="humano",
        autor_nome=author,
        enviado_por=uuid.UUID(current_user.app_user_id),
        texto=payload.caption,
        tipo=tipo,
        media_path=stored.path,
        media_mime=stored.mime,
        media_nome=stored.nome,
        media_tamanho=stored.tamanho,
    )
    db.add(msg)
    conv.ultima_mensagem = payload.caption or media_snippet(tipo)
    conv.updated_at = dt.datetime.now(dt.timezone.utc)
    db.flush()
    db.refresh(msg)
    db.commit()

    signed = storage.sign([stored.path])
    return MessageOut.from_model(msg, media_url=signed.get(stored.path))


@router.delete("/{conversation_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_conversation(
    conversation_id: str,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_role(["admin"])),
    storage: SupabaseStorage = Depends(get_storage),
) -> Response:
    """Excluir permanentemente uma conversa e tudo que ela contém (admin-only).

    Ação destrutiva e irreversível: remove a conversa, suas mensagens (cascata
    via FK ``messages.conversation_id``) e limpa a mídia no Storage (best-effort).
    Restrita ao admin — o inbox é acessível a outros papéis, mas a exclusão não.
    Tenant-scoped (RLS): só apaga conversas da própria igreja.
    """
    conv = _get_conversation(db, conversation_id)

    # Coleta os ponteiros de mídia ANTES de apagar (a cascata leva as mensagens
    # junto). A limpeza no Storage é best-effort e roda após o commit, então
    # nunca bloqueia a exclusão da conversa em si.
    media_paths = list(
        db.execute(
            select(Message.media_path).where(
                Message.conversation_id == conv.id,
                Message.media_path.is_not(None),
            )
        ).scalars().all()
    )

    db.delete(conv)  # ON DELETE CASCADE remove as mensagens da conversa
    db.commit()

    if media_paths:
        storage.remove(media_paths)

    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def _author_caption(author: str, text: str | None) -> str:
    """Prefixa o nome de quem respondeu no texto que vai pro WhatsApp.

    O contato precisa saber QUEM respondeu (a igreja usa um único número). O nome
    vai em negrito + quebra de linha antes da mensagem; sem texto (mídia sem
    legenda), envia só o nome. No banco guardamos o texto limpo — o painel já
    exibe o nome como rótulo, então não há duplicação.
    """
    base = f"*{author}:*"
    return f"{base}\n{text}" if text else base


def _parse_uuid(value: str) -> uuid.UUID:
    try:
        return uuid.UUID(value)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Conversa não encontrada"
        ) from exc


def _get_conversation(db: Session, conversation_id: str) -> Conversation:
    conv = db.execute(
        select(Conversation).where(Conversation.id == _parse_uuid(conversation_id))
    ).scalar_one_or_none()
    if conv is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Conversa não encontrada"
        )
    return conv


def _get_conversation_for_update(db: Session, conversation_id: str) -> Conversation:
    conv = db.execute(
        select(Conversation)
        .where(Conversation.id == _parse_uuid(conversation_id))
        .with_for_update()
    ).scalar_one_or_none()
    if conv is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Conversa não encontrada"
        )
    return conv


def _respect_manual_contact_preference(db: Session, conv: Conversation) -> None:
    """Require confirmed current consent before text or media delivery."""
    if conv.pessoa_id is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Consentimento para envio não confirmado.",
        )
    preference = db.execute(
        select(Pessoa.optout, Pessoa.consentimento, _latest_manual_consent_version()).where(
            Pessoa.id == conv.pessoa_id,
            Pessoa.igreja_id == conv.igreja_id,
        )
    ).one_or_none()
    if preference is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Contato indisponível para envio.",
        )
    optout, consentimento, accepted_version = preference
    if not _manual_delivery_blocked(
        conv.pessoa_id, optout, consentimento, accepted_version,
        get_settings().agent_term_version,
    ):
        return
    if optout is not True:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Consentimento para envio não confirmado.",
        )
    raise HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail="Este contato pediu para não receber mensagens. Envio bloqueado.",
    )


def _authorize_conversation_view(conv: Conversation, current_user: CurrentUser) -> None:
    """Visão restrita (#5): o "responsável" só acessa as conversas atribuídas a
    ele; admin/pastor (visão completa) acessam qualquer conversa do tenant.

    Retorna 404 (não 403) para um responsável que tenta uma conversa que não é
    sua — não confirma a existência da conversa para quem não deveria vê-la.
    """
    if has_full_inbox(current_user.roles):
        return
    holder = str(conv.assumido_por) if conv.assumido_por else None
    if holder != current_user.app_user_id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Conversa não encontrada"
        )


def _conflict(conv: Conversation) -> HTTPException:
    """Build a 409 carrying the conversation's real holder (stale)."""
    return HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail={
            "error": "already_assumed",
            "message": "Conversa já foi assumida por outro usuário",
            "estado": conv.estado,
            "assumidoPor": str(conv.assumido_por) if conv.assumido_por else None,
        },
    )
