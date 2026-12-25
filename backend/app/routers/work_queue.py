"""Work-queue router — shared queue actions and internal messages (F5).

Endpoints:
  - GET  /work-queue                     list items the caller can resolve
  - POST /work-queue/{itemId}/action     assume/assign/resolve an item
                                         (concurrency-safe)
  - POST /work-queue/{itemId}/message    post an internal note to the contact

Role gating (delta-006): an item is only listed/actionable by roles able to
resolve its type. Concurrent changes remain conflict-safe. Pastor and admin may
move an assumed item to someone else; other broad roles only when its current
holder is absent, revoked or no longer capable of resolving that item type.
Only the holder, the pastor or the admin resolves an item, saying what was done.
"""

from __future__ import annotations

import logging
import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field, StringConstraints, field_validator
from sqlalchemy import Text, and_, cast, func, or_, select, true
from sqlalchemy.dialects.postgresql import aggregate_order_by
from sqlalchemy.orm import Session, aliased

from app.db.models import (
    AppUser,
    Celula,
    CelulaMembro,
    Conversation,
    Message,
    Pessoa,
    UserRole,
    WorkQueueItem,
)
from app.db.session import get_db
from app.deps import CurrentUser, get_current_user
from app.domain.conversations import has_full_inbox
from app.domain.phone import normalize_phone
from app.domain.work_queue import (
    can_resolve,
    format_internal_message,
    has_tenant_queue_scope,
    manages_queue,
    resolvable_tipos,
)
from app.routers._common import Page, PaginationParams, choque_vira_aviso
from app.services.pessoa_dedup import lock_canonical_phone
from app.services.sla_engine import close_finished_escalations

logger = logging.getLogger("pastorai.work_queue")

router = APIRouter(prefix="/work-queue", tags=["work-queue"])

ACTIVE_QUEUE_STATUSES = ("aberto", "assumido")


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------
class WorkItemOut(BaseModel):
    id: str
    tipo: str
    titulo: str
    contexto: str | None = None
    status: str | None = None
    pessoaId: str | None = None  # noqa: N815
    pessoaNome: str | None = None  # noqa: N815
    responsavelId: str | None = None  # noqa: N815
    prioridade: int | None = None
    canMessage: bool = False  # noqa: N815 - capacidade resolvida no servidor
    # ISO-8601 deadline (when present) so the panel can render the deadline-badge
    # and re-order items by urgency without an extra round-trip.
    prazo: str | None = None

    @classmethod
    def from_model(
        cls,
        i: WorkQueueItem,
        *,
        can_message: bool = False,
        pessoa_nome: str | None = None,
    ) -> "WorkItemOut":
        return cls(
            id=str(i.id),
            tipo=i.tipo,
            titulo=i.titulo,
            contexto=i.contexto,
            status=i.status,
            pessoaId=str(i.pessoa_id) if i.pessoa_id else None,
            pessoaNome=pessoa_nome,
            responsavelId=str(i.responsavel_id) if i.responsavel_id else None,
            prioridade=i.prioridade,
            canMessage=can_message,
            prazo=i.prazo.isoformat() if i.prazo else None,
        )


class WorkSnapshot(Page[WorkItemOut]):
    revision: str


class ActionRequest(BaseModel):
    action: Literal["assume", "assign", "resolve"]
    responsavelId: str | None = None  # noqa: N815
    # O que foi feito, em poucas palavras: obrigatório para ``resolve``.
    mensagem: (
        Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)] | None
    ) = None

    @field_validator("responsavelId")
    @classmethod
    def _uuid_opt(cls, value: str | None) -> str | None:
        if value is None:
            return None
        try:
            uuid.UUID(value)
        except (ValueError, AttributeError) as exc:
            raise ValueError("responsavelId inválido") from exc
        return value


class ActionResponse(BaseModel):
    status: str
    itemId: str  # noqa: N815
    responsavelId: str | None = None  # noqa: N815


class MessageRequest(BaseModel):
    mensagem: str = Field(min_length=1, max_length=2000)

    @field_validator("mensagem")
    @classmethod
    def _strip(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("mensagem obrigatória")
        return value


class MessageResponse(BaseModel):
    status: str
    messageId: str  # noqa: N815


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------
@router.get("", response_model=Page[WorkItemOut])
def list_items(
    pagination: PaginationParams = Depends(),
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(get_current_user),
) -> Page[WorkItemOut]:
    """List queue items the caller is allowed to resolve (delta-006)."""

    tipos = list(resolvable_tipos(current_user.roles))
    if not tipos:
        return Page[WorkItemOut](
            items=[], page=pagination.page, pageSize=pagination.page_size, total=0
        )

    cond = and_(
        WorkQueueItem.tipo.in_(tipos),
        _operational_status_condition(),
        _work_item_scope_condition(db, current_user),
    )
    total = db.execute(
        select(func.count()).select_from(WorkQueueItem).where(cond)
    ).scalar_one()
    rows = db.execute(
        select(WorkQueueItem)
        .where(cond)
        .order_by(WorkQueueItem.prioridade.asc().nulls_last(),
                  WorkQueueItem.created_at.asc(), WorkQueueItem.id.asc())
        .offset(pagination.offset)
        .limit(pagination.limit)
    ).scalars().all()

    return Page[WorkItemOut](
        items=_items_out(db, current_user, rows),
        page=pagination.page,
        pageSize=pagination.page_size,
        total=int(total),
    )


@router.get("/snapshot", response_model=WorkSnapshot)
def list_snapshot(
    revision: Annotated[str | None, Query(pattern=r"^[0-9a-f]{32}$", max_length=32)] = None,
    pagination: PaginationParams = Depends(),
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(get_current_user),
) -> WorkSnapshot:
    """Read count, content revision and one page in one database snapshot.

    The revision detects changing pages; it grants no authority. Computing it
    scans visible active items in PostgreSQL, while only one page leaves the
    database. Action endpoints still validate current permissions and locks.
    """
    if pagination.page > 1 and revision is None:
        raise HTTPException(status_code=422, detail="Revisão obrigatória após a primeira página")
    filtered = select(WorkQueueItem).where(
        WorkQueueItem.tipo.in_(list(resolvable_tipos(current_user.roles))),
        _operational_status_condition(),
        _work_item_scope_condition(db, current_user),
    ).cte("visible_queue")
    order = (filtered.c.prioridade.asc().nulls_last(),
             filtered.c.created_at.asc(), filtered.c.id.asc())
    fingerprint = func.md5(cast(func.jsonb_build_array(
        filtered.c.id, filtered.c.tipo, filtered.c.titulo, filtered.c.contexto,
        filtered.c.status, filtered.c.pessoa_id, filtered.c.responsavel_id,
        filtered.c.prioridade, filtered.c.prazo, filtered.c.created_at,
    ), Text))
    summary = select(
        func.count().label("total"),
        func.md5(func.coalesce(func.string_agg(
            fingerprint, aggregate_order_by("", *order)), "")).label("revision"),
    ).select_from(filtered).cte("queue_summary")
    page = select(filtered).order_by(*order).offset(pagination.offset).limit(pagination.limit).cte("queue_page")
    item = aliased(WorkQueueItem, page)
    result = db.execute(select(summary.c.total, summary.c.revision, item)
        .select_from(summary.outerjoin(page, true()))
        .order_by(page.c.prioridade.asc().nulls_last(), page.c.created_at.asc(), page.c.id.asc())).all()
    total, current_revision, _ = result[0]
    if revision is not None and revision != current_revision:
        raise HTTPException(status_code=409, detail="A fila mudou. Atualize a lista.")
    rows = [row[2] for row in result if row[2] is not None]
    return WorkSnapshot(
        items=_items_out(db, current_user, rows),
        page=pagination.page, pageSize=pagination.page_size, total=int(total), revision=current_revision,
    )


@router.post("/{item_id}/action", response_model=ActionResponse)
@choque_vira_aviso
def act_on_item(
    item_id: str,
    payload: ActionRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(get_current_user),
) -> ActionResponse:
    """Assume, assign or resolve a queue item, guarding concurrent state changes.

    The row is locked FOR UPDATE. A competing change remains a 409 while the
    current holder is active and capable, except for the pastor and the admin,
    who may move the item. A broad role using ``assign`` may recover orphaned
    work after the new destination passes tenant, revocation and capability
    validation.
    """

    if payload.action == "assign":
        if not has_tenant_queue_scope(current_user.roles):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Você não tem permissão para atribuir itens da fila",
            )
        if not payload.responsavelId:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="responsavelId é obrigatório para assign",
            )
    pessoa = conversation = None
    if payload.action == "resolve":
        if not payload.mensagem:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Escreva em poucas palavras o que foi feito.",
            )
        pessoa, conversation = _lock_person_thread(db, item_id, current_user)

    item = _get_item_for_update(db, item_id, current_user)

    if not can_resolve(current_user.roles, item.tipo):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Você não pode resolver itens deste tipo",
        )

    if item.status is not None and item.status not in ACTIVE_QUEUE_STATUSES:
        raise _conflict(item)

    if payload.action == "resolve":
        return _resolve_item(
            db, current_user, item, payload.mensagem, pessoa, conversation
        )

    if payload.action == "assign":
        new_responsible = _resolve_assign_target(
            db,
            current_user,
            payload.responsavelId,
            item.tipo,
        )
    else:  # assume
        new_responsible = current_user.app_user_id

    current_responsible = (
        str(item.responsavel_id) if item.responsavel_id else None
    )

    # Concurrency / stale detection.
    if item.status == "assumido":
        if current_responsible == new_responsible:
            # Idempotent: already assigned to the intended responsible.
            return ActionResponse(
                status=item.status,
                itemId=str(item.id),
                responsavelId=current_responsible,
            )
        if payload.action == "assume":
            raise _conflict(item)
        if not manages_queue(
            current_user.roles
        ) and _assignment_holder_is_active_and_capable(
            db,
            current_user,
            current_responsible,
            item.tipo,
        ):
            raise _conflict(item)
        # The target was fully validated above. Pastor and admin may undo a wrong
        # assignment; for the others reassignment is limited to an orphaned item,
        # avoiding silent last-write-wins between live holders.

    item.status = "assumido"
    item.responsavel_id = uuid.UUID(new_responsible)
    db.flush()
    db.refresh(item)
    db.commit()

    return ActionResponse(
        status="assumido",
        itemId=str(item.id),
        responsavelId=new_responsible,
    )


@router.post("/{item_id}/message", response_model=MessageResponse)
def send_internal_message(
    item_id: str,
    payload: MessageRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(get_current_user),
) -> MessageResponse:
    """Post an internal note ('Nome [papel]: mensagem') to the item's contact."""

    item = db.execute(
        select(WorkQueueItem).where(
            WorkQueueItem.id == _parse_uuid(item_id),
            _operational_status_condition(),
            _work_item_scope_condition(db, current_user),
        )
    ).scalar_one_or_none()
    if item is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Item não encontrado"
        )

    if not can_resolve(current_user.roles, item.tipo):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Você não pode atuar em itens deste tipo",
        )

    if item.pessoa_id is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Item sem pessoa associada para enviar mensagem",
        )

    igreja_uuid = uuid.UUID(current_user.igreja_id)
    pessoa = db.execute(
        select(Pessoa).where(
            Pessoa.id == item.pessoa_id,
            Pessoa.igreja_id == igreja_uuid,
        )
    ).scalar_one_or_none()
    if pessoa is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Pessoa associada ao item não encontrada",
        )

    conversation = _select_message_conversation(
        db, current_user, pessoa.id
    )

    # Visão restrita (#5): o "responsável" (sem visão completa) só anota em uma
    # conversa JÁ atribuída a ele — e não cria conversa nova. admin/pastor (visão
    # completa) seguem livres (a fila é o mecanismo de atribuição de trabalho).
    if conversation is None and not has_full_inbox(current_user.roles):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Conversa não encontrada"
        )

    if conversation is None:
        _lock_phone_to_open(db, igreja_uuid, pessoa.telefone)
        conversation = _select_message_conversation(
            db, current_user, pessoa.id
        ) or _open_conversation(db, igreja_uuid, pessoa, estado="humano")

    texto = format_internal_message(
        current_user.nome, current_user.roles, payload.mensagem
    )
    message = _add_internal_note(db, igreja_uuid, conversation, texto)
    db.flush()
    db.refresh(message)
    db.commit()

    return MessageResponse(status="sent", messageId=str(message.id))


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def _operational_status_condition():
    """Legacy NULL queue status is operational and normalizes on action."""

    return or_(
        WorkQueueItem.status.is_(None),
        WorkQueueItem.status.in_(ACTIVE_QUEUE_STATUSES),
    )


def _items_out(
    db: Session, current_user: CurrentUser, rows: list[WorkQueueItem]
) -> list[WorkItemOut]:
    nomes = _person_names(db, current_user, rows)
    messageable = _messageable_person_ids(db, current_user, set(nomes))
    return [
        WorkItemOut.from_model(
            row,
            can_message=row.pessoa_id in messageable,
            pessoa_nome=nomes.get(row.pessoa_id),
        )
        for row in rows
    ]


def _person_names(
    db: Session, current_user: CurrentUser, rows: list[WorkQueueItem]
) -> dict[uuid.UUID, str]:
    """Nome de cada pessoa das pendências, só as que são da igreja de quem pede."""
    pessoa_ids = {i.pessoa_id for i in rows if i.pessoa_id is not None}
    if not pessoa_ids:
        return {}
    return {
        pessoa_id: nome
        for pessoa_id, nome in db.execute(
            select(Pessoa.id, Pessoa.nome).where(
                Pessoa.igreja_id == uuid.UUID(current_user.igreja_id),
                Pessoa.id.in_(pessoa_ids),
            )
        ).all()
    }


def _messageable_person_ids(
    db: Session,
    current_user: CurrentUser,
    valid_pessoa_ids: set[uuid.UUID],
) -> set[uuid.UUID]:
    """Return people for which the caller can use the queue message action.

    Admin/pastor may start a conversation for any in-scope item with a person.
    Restricted inbox roles only receive the CTA when that person's conversation
    is already assigned to their AppUser. This mirrors ``send_internal_message``
    and prevents the interface from promising an action that will return 404.
    ``valid_pessoa_ids`` already belong to the caller's tenant (``_person_names``).
    """

    if not valid_pessoa_ids:
        return set()
    if has_full_inbox(current_user.roles):
        return valid_pessoa_ids

    conversations = db.execute(
        select(Conversation)
        .where(*_message_conversation_filters(current_user, valid_pessoa_ids))
        .order_by(
            Conversation.pessoa_id.asc(),
            *_message_conversation_order(),
        )
    ).scalars().all()

    # The rows are ordered by the same rule used by POST /message. Keeping the
    # first row per person makes the capability projection and the write target
    # select the exact same assigned thread, even with duplicate legacy rows.
    selected: dict[uuid.UUID, uuid.UUID] = {}
    for conversation in conversations:
        if conversation.pessoa_id is not None:
            selected.setdefault(conversation.pessoa_id, conversation.id)
    return set(selected)


def _lock_phone_to_open(db: Session, igreja_id: uuid.UUID, telefone: str) -> None:
    """A mesma trava de quem recebe mensagem, para a pessoa nunca ter duas conversas.

    Pedir só quando não há conversa, antes de qualquer outra trava, e procurar de novo
    depois dela: quem estava na frente pode ter aberto a conversa.
    """
    lock_canonical_phone(db, igreja_id=igreja_id, canonical=normalize_phone(telefone))


def _open_conversation(
    db: Session, igreja_id: uuid.UUID, pessoa: Pessoa, *, estado: str
) -> Conversation:
    conversation = Conversation(
        igreja_id=igreja_id,
        pessoa_id=pessoa.id,
        telefone=pessoa.telefone,
        estado=estado,
    )
    db.add(conversation)
    db.flush()  # assign conversation.id
    return conversation


def _add_internal_note(
    db: Session, igreja_id: uuid.UUID, conversation: Conversation, texto: str
) -> Message:
    """Anotação da equipe: nada é enviado.

    Não leva quem enviou nem id do WhatsApp. É o que a deixa fora do histórico que o
    robô lê (``agent.runtime._sent_to_person``).
    """
    message = Message(
        igreja_id=igreja_id,
        conversation_id=conversation.id,
        direcao="out",
        autor="humano",
        texto=texto,
    )
    db.add(message)
    conversation.ultima_mensagem = texto
    return message


def _lock_person_thread(
    db: Session, item_id: str, current_user: CurrentUser
) -> tuple[Pessoa | None, Conversation | None]:
    """Trava, antes da pendência, a conversa e a pessoa dela.

    É a ordem de quem recebe mensagem (telefone, conversa, depois pessoa) e a de
    ``archive_pessoa`` (pessoa, depois fila): sem ela, concluir ao mesmo tempo que
    um dos dois derrubaria alguém.
    """
    igreja_id = uuid.UUID(current_user.igreja_id)
    da_pendencia = db.execute(
        select(Pessoa.id, Pessoa.telefone)
        .join(WorkQueueItem, WorkQueueItem.pessoa_id == Pessoa.id)
        .where(
            Pessoa.igreja_id == igreja_id,
            WorkQueueItem.id == _parse_uuid(item_id),
            _work_item_scope_condition(db, current_user),
        )
    ).one_or_none()
    if da_pendencia is None:
        return None, None
    pessoa_id, telefone = da_pendencia
    da_pessoa = (
        select(Conversation)
        .where(
            Conversation.igreja_id == igreja_id, Conversation.pessoa_id == pessoa_id
        )
        .order_by(*_message_conversation_order())
        .limit(1)
        .with_for_update()
    )
    conversation = db.execute(da_pessoa).scalar_one_or_none()
    if conversation is None:
        _lock_phone_to_open(db, igreja_id, telefone)
        conversation = db.execute(da_pessoa).scalar_one_or_none()
    pessoa = db.execute(
        select(Pessoa)
        .where(Pessoa.id == pessoa_id, Pessoa.igreja_id == igreja_id)
        .with_for_update(read=True, key_share=True)
    ).scalar_one_or_none()
    return pessoa, conversation


def _resolve_item(
    db: Session,
    current_user: CurrentUser,
    item: WorkQueueItem,
    mensagem: str,
    pessoa: Pessoa | None,
    conversation: Conversation | None,
) -> ActionResponse:
    """Conclui a pendência já travada, anota o que foi feito e fecha o aviso dela.

    A anotação vai para a conversa da pessoa mesmo que ela não esteja com quem
    conclui. Sem conversa, abre uma que continua com o robô. Sem pessoa, o texto fica
    na própria pendência.
    """
    responsavel_id = str(item.responsavel_id) if item.responsavel_id else None
    if responsavel_id != current_user.app_user_id and not manages_queue(
        current_user.roles
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=(
                "Só quem está com a pendência, o pastor ou o administrador pode "
                "concluir. Assuma primeiro."
            ),
        )

    texto = format_internal_message(current_user.nome, current_user.roles, mensagem)
    if pessoa is None:
        item.contexto = f"{item.contexto}\n{texto}" if item.contexto else texto
    else:
        if conversation is None:
            conversation = _open_conversation(db, item.igreja_id, pessoa, estado="ia")
        _add_internal_note(db, item.igreja_id, conversation, texto)

    item.status = "resolvido"
    db.flush()
    close_finished_escalations(db, item.igreja_id)
    db.commit()

    return ActionResponse(
        status="resolvido", itemId=str(item.id), responsavelId=responsavel_id
    )


def _select_message_conversation(
    db: Session,
    current_user: CurrentUser,
    pessoa_id: uuid.UUID,
) -> Conversation | None:
    """Pick the single queue-message thread using a stable tenant-safe rule.

    Restricted roles only consider conversations assigned to their AppUser.
    Broad inbox roles prefer the official, most recently updated thread. UUID
    is the final tie-breaker, so a retry cannot drift to another conversation.
    """

    return db.execute(
        select(Conversation)
        .where(*_message_conversation_filters(current_user, {pessoa_id}))
        .order_by(*_message_conversation_order())
        .limit(1)
    ).scalar_one_or_none()


def _message_conversation_filters(
    current_user: CurrentUser,
    pessoa_ids: set[uuid.UUID],
) -> tuple:
    filters = [
        Conversation.igreja_id == uuid.UUID(current_user.igreja_id),
        Conversation.pessoa_id.in_(pessoa_ids),
    ]
    if not has_full_inbox(current_user.roles):
        filters.append(
            Conversation.assumido_por == uuid.UUID(current_user.app_user_id)
        )
    return tuple(filters)


def _message_conversation_order() -> tuple:
    """Canonical priority for duplicate conversation rows of one person."""

    return (
        Conversation.numero_oficial.desc(),
        Conversation.updated_at.desc(),
        Conversation.id.asc(),
    )


def _parse_uuid(value: str) -> uuid.UUID:
    try:
        return uuid.UUID(value)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Item não encontrado"
        ) from exc


def _resolve_assign_target(
    db: Session,
    current_user: CurrentUser,
    responsavel_id: str,
    item_tipo: str,
) -> str:
    """Resolve an eligible assignment target inside the authenticated tenant."""

    igreja_id = uuid.UUID(current_user.igreja_id)
    target_id = db.execute(
        select(AppUser.id).where(
            AppUser.id == uuid.UUID(responsavel_id),
            AppUser.igreja_id == igreja_id,
            or_(AppUser.status.is_(None), AppUser.status == "ativo"),
        )
    ).scalar_one_or_none()
    if target_id is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Responsável não encontrado",
        )

    target_roles = db.execute(
        select(UserRole.papel).where(
            UserRole.user_id == target_id,
            UserRole.igreja_id == igreja_id,
        )
    ).scalars().all()
    if not can_resolve(target_roles, item_tipo):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Responsável não pode resolver itens deste tipo",
        )

    return str(target_id)


def _assignment_holder_is_active_and_capable(
    db: Session,
    current_user: CurrentUser,
    responsavel_id: str | None,
    item_tipo: str,
) -> bool:
    """Whether an existing holder still owns a conflict-safe assignment."""

    if responsavel_id is None:
        return False

    igreja_id = uuid.UUID(current_user.igreja_id)
    holder_id = uuid.UUID(responsavel_id)
    holder = db.execute(
        select(AppUser).where(
            AppUser.id == holder_id,
            AppUser.igreja_id == igreja_id,
        )
    ).scalar_one_or_none()
    if holder is None or holder.status not in {None, "ativo"}:
        return False

    holder_roles = db.execute(
        select(UserRole.papel).where(
            UserRole.user_id == holder_id,
            UserRole.igreja_id == igreja_id,
        )
    ).scalars().all()
    return can_resolve(holder_roles, item_tipo)


def _work_item_scope_condition(db: Session, current_user: CurrentUser):
    """Predicado canônico de escopo para lista e acesso direto à fila.

    Papéis pastorais amplos veem a fila do tenant. Os demais veem somente itens
    atribuídos a si, ligados à própria Pessoa ou a um membro ativo de célula
    ativa que lideram. Sem Pessoa vinculada, a atribuição explícita continua
    funcionando e todo o restante falha fechado.
    """

    igreja_id = uuid.UUID(current_user.igreja_id)
    tenant_condition = WorkQueueItem.igreja_id == igreja_id
    if has_tenant_queue_scope(current_user.roles):
        return tenant_condition

    visible = [
        WorkQueueItem.responsavel_id == uuid.UUID(current_user.app_user_id),
    ]
    actor_pessoa_id = db.execute(
        select(AppUser.pessoa_id).where(
            AppUser.id == uuid.UUID(current_user.app_user_id),
            AppUser.igreja_id == igreja_id,
        )
    ).scalar_one_or_none()

    if actor_pessoa_id is not None:
        led_cell_members = (
            select(CelulaMembro.pessoa_id)
            .join(Celula, Celula.id == CelulaMembro.celula_id)
            .where(
                CelulaMembro.igreja_id == igreja_id,
                CelulaMembro.ativo.is_(True),
                Celula.igreja_id == igreja_id,
                Celula.ativo.is_(True),
                Celula.lider_id == actor_pessoa_id,
            )
        )
        visible.extend(
            [
                WorkQueueItem.pessoa_id == actor_pessoa_id,
                WorkQueueItem.pessoa_id.in_(led_cell_members),
            ]
        )

    return and_(tenant_condition, or_(*visible))


def _get_item_for_update(
    db: Session, item_id: str, current_user: CurrentUser
) -> WorkQueueItem:
    item = db.execute(
        select(WorkQueueItem)
        .where(
            WorkQueueItem.id == _parse_uuid(item_id),
            _work_item_scope_condition(db, current_user),
        )
        .with_for_update()
    ).scalar_one_or_none()
    if item is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Item não encontrado"
        )
    return item


def _conflict(item: WorkQueueItem) -> HTTPException:
    """Build a 409 carrying the item's real current state (stale)."""
    return HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail={
            "error": "stale_item",
            "message": "Item já foi assumido ou resolvido por outro usuário",
            "status": item.status,
            "responsavelId": str(item.responsavel_id)
            if item.responsavel_id
            else None,
        },
    )
