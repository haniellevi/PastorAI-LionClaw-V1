"""Team router — invites, accumulated-role management and access revocation.

Endpoints (RF-40 / RF-04 / F3):
  - POST   /team/invite           create a convidado app_user + Brevo activation
  - PUT    /team/{usuarioId}/roles  edit accumulated roles (union)
  - PUT    /team/{usuarioId}/pessoa  link, swap or unlink the account's Pessoa
  - DELETE /team/{usuarioId}      revoke access (soft: status -> 'revogado')

A duplicate e-mail anywhere in the platform is rejected (409), matching Clerk's
global identity namespace. Roles are stored as the union of user_roles (F3).
Removing/demoting (roles) or revoking (access) the LAST active admin is blocked
so a tenant never loses its administrator. Config screens are admin-only
(delta-005).
"""

from __future__ import annotations

import logging
import uuid
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy import func, or_, select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session, joinedload

from app.config import get_settings
from app.db.models import AppUser, Celula, Igreja, Pessoa, UserRole
from app.db.session import get_db
from app.deps import (
    ADMIN_ROLE,
    REVOKED_USER_STATUS,
    CurrentUser,
    get_current_user,
    require_role,
)
from app.domain.conversations import INBOX_ROLES, can_access_inbox
from app.domain.work_queue import TIPO_RESOLVER_ROLES, resolvable_tipos
from app.routers._common import Page, PaginationParams, choque_vira_aviso
from app.services.brevo import BrevoClient, BrevoError, get_brevo_client
from app.services.clerk import ClerkClient, get_clerk_client
from app.services.cell_leadership import resolve_effective_access, sync_role_after_activation
from app.services.frontend_auth_links import build_frontend_auth_link
from app.services.invite_identity import (
    assert_invite_email_available,
    get_invite_identity_db,
)

logger = logging.getLogger("pastorai.team")

router = APIRouter(prefix="/team", tags=["team"])

VALID_ROLES = {
    "admin",
    "operador",
    "pastor",
    "lider_g12",
    "lider_consol",
    "lider_celula",
    "lider_mult",
    "membro",
}

# Papel atribuído automaticamente a quem é convidado: convites não escolhem
# papéis — somente pessoas já cadastradas têm os papéis editados (delta-049).
MEMBRO_ROLE = "membro"

# Papéis de coordenação do Enviar: os que têm acesso padrão à tela, mais
# lider_consol, explicitamente incluído no pré-requisito de vínculo.
ENVIAR_COORDINATION_ROLES = frozenset({
    "admin", "pastor", "lider_consol", "lider_g12", "lider_celula", "lider_mult",
})


class InviteRequest(BaseModel):
    """Convite concede somente acesso ao painel, sempre com papel base membro.

    Vínculo e liderança de célula são operações independentes. ``extra=forbid``
    rejeita inclusive o antigo ``celulaId`` em novos convites. Na ativação,
    ``celula_pendente_id`` legado é descartado sem criar vínculo.
    """

    model_config = ConfigDict(extra="forbid")

    pessoaId: str | None = Field(default=None)  # noqa: N815 - Parte A
    nome: str | None = Field(default=None, max_length=200)  # Parte B
    email: str = Field(min_length=3, max_length=320)

    @field_validator("email")
    @classmethod
    def _email(cls, value: str) -> str:
        value = value.strip().lower()
        if "@" not in value or "." not in value.split("@")[-1]:
            raise ValueError("e-mail inválido")
        return value

    @field_validator("nome")
    @classmethod
    def _nome(cls, value: str | None) -> str | None:
        if value is None:
            return None
        value = value.strip()
        return value or None

    @model_validator(mode="after")
    def _target(self) -> "InviteRequest":
        if not self.pessoaId and not self.nome:
            raise ValueError(
                "Informe a pessoa a convidar (pessoaId) ou o nome para cadastrar"
            )
        return self


class InviteResponse(BaseModel):
    usuarioId: str  # noqa: N815
    status: str  # convidado
    emailEnviado: bool  # noqa: N815


class RolesRequest(BaseModel):
    papeis: list[str]

    @field_validator("papeis")
    @classmethod
    def _papeis(cls, value: list[str]) -> list[str]:
        normalized: list[str] = []
        for raw in value:
            role = (raw or "").strip().lower()
            if role not in VALID_ROLES:
                raise ValueError(f"papel inválido: {raw}")
            if role not in normalized:
                normalized.append(role)
        return normalized


class RolesResponse(BaseModel):
    usuarioId: str  # noqa: N815
    papeis: list[str]


class RevokeResponse(BaseModel):
    usuarioId: str  # noqa: N815
    status: str  # revogado


class TeamMemberOut(BaseModel):
    """A panel user with its accumulated roles (for assignment pickers)."""

    usuarioId: str  # noqa: N815
    nome: str
    email: str
    status: str | None = None
    papeis: list[str]
    pessoaId: str | None = None  # noqa: N815 - liga ao registro de Pessoa


class TeamListMemberOut(TeamMemberOut):
    """Status do vínculo exposto somente ao admin na lista de equipe."""

    pessoaVinculo: Literal["ativa", "sem_vinculo", "pessoa_inativa"] | None = None  # noqa: N815


class TeamListOut(Page[TeamListMemberOut]):
    """Lista de equipe com resumo administrativo opcional."""

    sem_pessoa_ativa_coordenacao: int | None = None


class TeamLookupOut(TeamMemberOut):
    """Minimal assignment-picker projection with server-derived capabilities."""

    tiposFila: list[str] = Field(default_factory=list)  # noqa: N815


class InboxLookupOut(BaseModel):
    """Minimal transfer destination, without e-mail or person data."""

    usuarioId: str  # noqa: N815
    nome: str
    papeis: list[str]


def _activation_link(app_user_id: uuid.UUID, clerk: ClerkClient) -> str:
    """Link de ativação com token de convite assinado (expira em 7 dias)."""
    token = clerk.mint_invite_token(str(app_user_id))
    return build_frontend_auth_link(
        get_settings().frontend_url,
        "ativar",
        token,
    )


def _active_admin_user_ids(db: Session, igreja_id: uuid.UUID) -> set[uuid.UUID]:
    """Admins que possuem acesso utilizável, não apenas um papel persistido.

    ``status IS NULL`` é legado ativo. Convidado/revogado e conta sem Clerk não
    sustentam o piso de último administrador.
    """
    rows = db.execute(
        select(UserRole.user_id)
        .join(AppUser, AppUser.id == UserRole.user_id)
        .where(
            UserRole.igreja_id == igreja_id,
            UserRole.papel == ADMIN_ROLE,
            AppUser.igreja_id == igreja_id,
            AppUser.clerk_user_id.is_not(None),
            or_(AppUser.status.is_(None), AppUser.status == "ativo"),
        )
    ).scalars().all()
    return set(rows)


def _pessoa_ativa_para_vinculo(pessoa: Pessoa | None) -> bool:
    """Repete a regra de elegibilidade do vínculo administrativo."""

    return pessoa is not None and pessoa.arquivada_em is None and not pessoa.sem_interesse


def _convite_pendente(conta: AppUser) -> bool:
    """Convite ainda não ativado: ninguém entrou no painel com esta conta."""

    return conta.status == "convidado" and conta.clerk_user_id is None


def _pessoa_ativa_query_conditions(pessoa_model=Pessoa):
    """Predicados SQL equivalentes a ``_pessoa_ativa_para_vinculo``."""

    return (pessoa_model.arquivada_em.is_(None), pessoa_model.sem_interesse.is_(False))


def _pessoas_ativas_para_vinculo(
    db: Session, igreja_id: uuid.UUID, pessoa_ids: set[uuid.UUID]
) -> set[uuid.UUID]:
    if not pessoa_ids:
        return set()
    pessoas = db.scalars(
        select(Pessoa).where(
            Pessoa.igreja_id == igreja_id,
            Pessoa.id.in_(pessoa_ids),
        )
    ).all()
    return {pessoa.id for pessoa in pessoas if _pessoa_ativa_para_vinculo(pessoa)}


def _count_coordenacao_sem_pessoa_ativa(db: Session, igreja_id: uuid.UUID) -> int:
    pessoa_ativa = (
        select(Pessoa.id)
        .where(
            Pessoa.igreja_id == AppUser.igreja_id,
            Pessoa.id == AppUser.pessoa_id,
            *_pessoa_ativa_query_conditions(),
        )
        .correlate(AppUser)
        .exists()
    )
    coordination_user_ids = select(UserRole.user_id).where(
        UserRole.igreja_id == igreja_id,
        UserRole.papel.in_(tuple(sorted(ENVIAR_COORDINATION_ROLES))),
    )
    count = db.scalar(
        select(func.count(AppUser.id)).where(
            AppUser.igreja_id == igreja_id,
            or_(AppUser.status.is_(None), AppUser.status == "ativo"),
            AppUser.id.in_(coordination_user_ids),
            or_(AppUser.pessoa_id.is_(None), ~pessoa_ativa),
        )
    )
    return int(count or 0)


def _lock_target_identity(
    db: Session, *, igreja_id: uuid.UUID, app_user: AppUser
) -> AppUser:
    """Serializa gestão de acesso/papéis com a ficha e a liderança da pessoa.

    Ordem: Pessoa -> Igreja -> AppUser -> UserRole. Toda gravação em ``pessoas``
    trava a Pessoa e, pelo gatilho de cobrança, a Igreja; na ordem contrária as
    duas telas esperavam uma pela outra e o PostgreSQL derrubava uma delas.
    Pessoa -> AppUser também coincide com ``cell_leadership``: revoke/roles não
    podem observar "sem liderança" e commitar depois que outra transação criou
    uma célula ativa para a mesma pessoa.

    O caller já segura a Igreja com ``share=True``. Isso faz a exclusão da igreja,
    que trava Igreja -> Pessoa, esperar antes da primeira Pessoa. As travas são
    NO KEY para conviver com a chave estrangeira de quem grava outra ficha.
    """

    pessoa_id = getattr(app_user, "pessoa_id", None)
    if pessoa_id is not None:
        pessoa_exists = db.execute(
            select(Pessoa.id)
            .where(Pessoa.id == pessoa_id, Pessoa.igreja_id == igreja_id)
            .with_for_update(key_share=True)
        ).scalar_one_or_none()
        if pessoa_exists is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="O acesso possui um vínculo de pessoa inconsistente",
            )
    _lock_admin_floor(db, igreja_id)
    locked = db.execute(
        select(AppUser)
        .where(AppUser.id == app_user.id, AppUser.igreja_id == igreja_id)
        .with_for_update(of=AppUser, key_share=True)
        .execution_options(populate_existing=True)
    ).scalar_one_or_none()
    if locked is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Usuário não encontrado"
        )
    if getattr(locked, "pessoa_id", None) != pessoa_id:
        # O vínculo mudou antes das travas: a Pessoa travada não é mais a da conta.
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Outra alteração estava em andamento. Tente de novo.",
        )
    return locked


def _lock_admin_floor(
    db: Session, igreja_id: uuid.UUID, *, share: bool = False
) -> None:
    """Serializa por igreja antes de recontar e reduzir administradores.

    ``share`` só faz esperar quem trava a Igreja inteira (checkout, painel master
    e exclusão); as fichas e outras gestões de acesso seguem.
    """

    locked = db.execute(
        select(Igreja.id)
        .where(Igreja.id == igreja_id)
        .with_for_update(read=share, key_share=True)
    ).scalar_one_or_none()
    if locked is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Não foi possível validar o piso administrativo da igreja",
        )


@router.get(
    "",
    response_model=TeamListOut,
    response_model_exclude_unset=True,
)
def list_members(
    pagination: PaginationParams = Depends(),
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(
        require_role(["admin", "pastor", "lider_g12"])
    ),
) -> TeamListOut:
    """List tenant members with e-mail and accumulated roles (F3).

    Restrita a quem enxerga a tela Equipe (admin/pastor/lider_g12): a resposta
    expõe e-mail (PII) e o mapa de papéis. O painel usa GET /team/lookup (enxuto,
    sem e-mail) para resolver nomes — não este endpoint. Paginado (RNF-09).
    """

    igreja_id = uuid.UUID(current_user.igreja_id)
    total = db.execute(
        select(func.count()).select_from(AppUser)
    ).scalar_one()
    users = db.execute(
        select(AppUser)
        .order_by(AppUser.nome.asc())
        .offset(pagination.offset)
        .limit(pagination.limit)
    ).scalars().all()

    role_rows = db.execute(
        select(UserRole.user_id, UserRole.papel)
    ).all()
    roles_by_user: dict[uuid.UUID, list[str]] = {}
    for user_id, papel in role_rows:
        roles_by_user.setdefault(user_id, []).append(papel)

    is_admin = ADMIN_ROLE in current_user.roles
    active_pessoa_ids: set[uuid.UUID] = set()
    missing_active_coordination = 0
    if is_admin:
        page_pessoa_ids = {u.pessoa_id for u in users if u.pessoa_id is not None}
        active_pessoa_ids = _pessoas_ativas_para_vinculo(db, igreja_id, page_pessoa_ids)
        missing_active_coordination = _count_coordenacao_sem_pessoa_ativa(db, igreja_id)

    items = []
    for user in users:
        item = dict(
            usuarioId=str(user.id),
            nome=user.nome,
            email=user.email,
            status=user.status,
            papeis=sorted(roles_by_user.get(user.id, [])),
            pessoaId=str(user.pessoa_id) if user.pessoa_id else None,
        )
        if is_admin:
            item["pessoaVinculo"] = (
                "sem_vinculo"
                if user.pessoa_id is None
                else "ativa"
                if user.pessoa_id in active_pessoa_ids
                else "pessoa_inativa"
            )
        items.append(TeamListMemberOut(**item))

    response = TeamListOut(
        items=items,
        page=pagination.page,
        pageSize=pagination.page_size,
        total=int(total),
    )
    if is_admin:
        response.sem_pessoa_ativa_coordenacao = missing_active_coordination
    return response


@router.get("/lookup", response_model=Page[TeamLookupOut])
def list_members_lookup(
    pagination: PaginationParams = Depends(),
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(
        require_role(["admin", "pastor", "lider_g12", "lider_consol"])
    ),
) -> Page[TeamLookupOut]:
    """Lista ENXUTA de destinos para o modal de atribuição da fila.

    Usa o mesmo gate da ação ``assign``: admin, pastor, líder G12 e líder de
    consolidação. Usuários que só assumem itens não recebem o diretório do
    tenant. Contagem e paginação já excluem contas sem capacidade para qualquer
    tipo de fila; o cliente percorre as páginas e filtra ``tiposFila`` para o
    item atual, enquanto o POST revalida o tipo. O e-mail (PII) continua omitido.
    """

    igreja_id = uuid.UUID(current_user.igreja_id)
    assignable_roles = {ADMIN_ROLE}
    for roles in TIPO_RESOLVER_ROLES.values():
        assignable_roles.update(roles)
    assignable_user_ids = select(UserRole.user_id).where(
        UserRole.igreja_id == igreja_id,
        UserRole.papel.in_(tuple(sorted(assignable_roles))),
    )
    lookup_filters = (
        AppUser.igreja_id == igreja_id,
        or_(AppUser.status.is_(None), AppUser.status == "ativo"),
        AppUser.id.in_(assignable_user_ids),
    )

    total = db.execute(
        select(func.count()).select_from(AppUser).where(*lookup_filters)
    ).scalar_one()
    users = db.execute(
        select(AppUser)
        .options(joinedload(AppUser.roles))
        .where(*lookup_filters)
        .order_by(AppUser.nome.asc())
        .offset(pagination.offset)
        .limit(pagination.limit)
    ).unique().scalars().all()

    return Page[TeamLookupOut](
        items=[
            TeamLookupOut(
                usuarioId=str(u.id),
                nome=u.nome,
                email="",  # PII omitida na busca enxuta do painel
                status=None,
                papeis=sorted(role.papel for role in u.roles),
                pessoaId=str(u.pessoa_id) if u.pessoa_id else None,
                tiposFila=sorted(
                    resolvable_tipos(role.papel for role in u.roles)
                ),
            )
            for u in users
        ],
        page=pagination.page,
        pageSize=pagination.page_size,
        total=int(total),
    )


def _require_inbox_lookup(
    current_user: CurrentUser = Depends(get_current_user),
) -> CurrentUser:
    """Gate the transfer directory with the canonical inbox role policy."""

    if not can_access_inbox(current_user.roles):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Você não tem permissão para acessar destinos do inbox",
        )
    return current_user


@router.get("/inbox-lookup", response_model=Page[InboxLookupOut])
def list_inbox_transfer_targets(
    pagination: PaginationParams = Depends(),
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(_require_inbox_lookup),
) -> Page[InboxLookupOut]:
    """List active same-tenant users eligible to receive a conversation.

    This endpoint is deliberately separate from ``/team/lookup``. Restricted
    inbox roles may discover only valid transfer destinations, never the queue
    assignment directory or user e-mails.
    """

    igreja_id = uuid.UUID(current_user.igreja_id)
    eligible_roles = tuple(sorted({ADMIN_ROLE, *INBOX_ROLES}))
    eligible_user_ids = select(UserRole.user_id).where(
        UserRole.igreja_id == igreja_id,
        UserRole.papel.in_(eligible_roles),
    )
    filters = (
        AppUser.igreja_id == igreja_id,
        or_(AppUser.status.is_(None), AppUser.status == "ativo"),
        AppUser.id.in_(eligible_user_ids),
    )

    total = db.execute(
        select(func.count()).select_from(AppUser).where(*filters)
    ).scalar_one()
    users = db.execute(
        select(AppUser)
        .options(joinedload(AppUser.roles))
        .where(*filters)
        .order_by(AppUser.nome.asc())
        .offset(pagination.offset)
        .limit(pagination.limit)
    ).unique().scalars().all()

    items: list[InboxLookupOut] = []
    for user in users:
        roles = sorted(role.papel for role in user.roles)
        # Defense in depth if storage ever contains a role outside the SQL set.
        if not can_access_inbox(roles):
            continue
        items.append(
            InboxLookupOut(
                usuarioId=str(user.id),
                nome=user.chat_nome or user.nome,
                papeis=roles,
            )
        )

    return Page[InboxLookupOut](
        items=items,
        page=pagination.page,
        pageSize=pagination.page_size,
        total=int(total),
    )


@router.post("/invite", response_model=InviteResponse)
def invite_member(
    payload: InviteRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_role(["admin"])),
    identity_db: Session = Depends(get_invite_identity_db),
    mailer: BrevoClient = Depends(get_brevo_client),
    clerk: ClerkClient = Depends(get_clerk_client),
) -> InviteResponse:
    """Cria somente acesso convidado + papel base membro e envia ativação.

    Parte A aponta para Pessoa já cadastrada, mesmo vinculada ou líder. Parte B
    coleta telefone na ativação, mas não escolhe nem altera célula. A Pessoa é
    travada na Parte A para impedir dois convites concorrentes com e-mails
    diferentes de vincularem dois AppUsers ao mesmo cadastro.
    """
    igreja_uuid = uuid.UUID(current_user.igreja_id)
    email = str(payload.email).strip().lower()

    # A sessão dedicada mantém a trava até esta rota terminar e enxerga todos
    # os tenants sem desfazer o pin RLS da sessão principal.
    assert_invite_email_available(identity_db, clerk, email)

    if payload.pessoaId:
        # Parte A — a pessoa JÁ está cadastrada (tem telefone). RLS escopa a
        # busca ao tenant, então um id de outra igreja resolve para None.
        try:
            pessoa_uuid = uuid.UUID(payload.pessoaId)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="pessoaId inválido",
            ) from exc
        pessoa = db.execute(
            select(Pessoa)
            .where(Pessoa.id == pessoa_uuid, Pessoa.igreja_id == igreja_uuid)
            .with_for_update()
        ).scalar_one_or_none()
        if pessoa is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Pessoa não encontrada"
            )
        if pessoa.arquivada_em is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Reative a pessoa antes de conceder acesso ao painel",
            )
        if pessoa.sem_interesse:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Pessoa sem interesse ministerial não pode receber acesso",
            )

        # Uma pessoa não pode ter dois logins.
        linked = db.execute(
            select(AppUser).where(
                AppUser.igreja_id == igreja_uuid,
                AppUser.pessoa_id == pessoa_uuid,
            )
        ).scalar_one_or_none()
        if linked is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Esta pessoa já possui acesso ao painel",
            )

        nome = pessoa.nome
        app_user = AppUser(
            igreja_id=igreja_uuid,
            nome=nome,
            email=email,
            status="convidado",
            pessoa_id=pessoa_uuid,
        )
    else:
        # Parte B — acesso convidado sem Pessoa; ativação coleta o telefone.
        nome = str(payload.nome)  # garantido pelo validador (Parte A ou B)
        app_user = AppUser(
            igreja_id=igreja_uuid,
            nome=nome,
            email=email,
            status="convidado",
            pessoa_id=None,
            celula_pendente_id=None,
        )

    db.add(app_user)
    db.flush()  # assign id

    # Convites entram sempre como MEMBRO (papéis são editados depois).
    db.add(UserRole(igreja_id=igreja_uuid, user_id=app_user.id, papel=MEMBRO_ROLE))

    db.refresh(app_user)
    db.commit()

    email_sent = False
    try:
        mailer.send_invite(
            to_email=email,
            nome=nome,
            activation_link=_activation_link(app_user.id, clerk),
        )
        email_sent = True
    except BrevoError:
        logger.warning("Invite created but activation email failed to send")

    return InviteResponse(
        usuarioId=str(app_user.id), status="convidado", emailEnviado=email_sent
    )


class PessoaLinkRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pessoaId: uuid.UUID | None  # noqa: N815 - null explícito para desvincular


class PessoaLinkResponse(BaseModel):
    usuarioId: str  # noqa: N815
    pessoaId: str | None  # noqa: N815


@router.put("/{usuario_id}/pessoa", response_model=PessoaLinkResponse)
def link_pessoa(
    usuario_id: uuid.UUID,
    payload: PessoaLinkRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_role(["admin"])),
) -> PessoaLinkResponse:
    """Liga a conta a uma Pessoa, troca ou desliga (``pessoaId`` nulo).

    Repetir o pedido não grava nada. Acesso e papéis ficam como estão; só o derivado
    ``lider_celula`` entra, quando a Pessoa nova já lidera célula ativa.
    """
    try:
        _trocar_vinculo(db, current_user, usuario_id=usuario_id, nova=payload.pessoaId)
        db.commit()
    except DBAPIError as exc:
        # Travas cruzadas com quem trava a conta antes da Pessoa (Enviar), ou outra
        # conta ligada à Pessoa por quem não a trava: aí quem recusa é o índice único.
        if getattr(exc.orig, "pgcode", None) not in ("40P01", "23505"):
            raise
        raise HTTPException(
            status.HTTP_409_CONFLICT, "Outra alteração estava em andamento. Tente de novo."
        ) from exc
    return PessoaLinkResponse(
        usuarioId=str(usuario_id),
        pessoaId=str(payload.pessoaId) if payload.pessoaId else None,
    )


def _trocar_vinculo(
    db: Session, current_user: CurrentUser, *, usuario_id: uuid.UUID, nova: uuid.UUID | None
) -> None:
    """Confere e grava o vínculo na ordem de travas de ``_lock_target_identity``.

    A Pessoa nova é travada junto com a antiga, por id: duas trocas cruzadas fazem
    fila em vez de uma esperar pela outra.
    """
    igreja_uuid = uuid.UUID(current_user.igreja_id)
    _lock_admin_floor(db, igreja_uuid, share=True)
    app_user = db.execute(
        select(AppUser).where(
            AppUser.id == usuario_id, AppUser.igreja_id == igreja_uuid
        )
    ).scalar_one_or_none()
    if app_user is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Usuário não encontrado")
    antiga = app_user.pessoa_id
    pessoas = db.execute(
        select(Pessoa)
        .where(
            Pessoa.igreja_id == igreja_uuid, Pessoa.id.in_({antiga, nova} - {None})
        )
        .order_by(Pessoa.id)
        .with_for_update(key_share=True)
        .execution_options(populate_existing=True)
    ).scalars().all()
    app_user = _lock_target_identity(db, igreja_id=igreja_uuid, app_user=app_user)

    if nova is not None:
        pessoa = next((p for p in pessoas if p.id == nova), None)
        if pessoa is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Pessoa não encontrada")
        if not _pessoa_ativa_para_vinculo(pessoa):
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "Selecione uma Pessoa ativa com interesse ministerial",
            )
        outra_conta = db.execute(
            select(AppUser)
            .where(
                AppUser.igreja_id == igreja_uuid,
                AppUser.pessoa_id == nova,
                AppUser.id != usuario_id,
            )
            .limit(1)
        ).scalar_one_or_none()
        if outra_conta is not None:
            # Só desvincular um convite deixaria valendo o link que já foi enviado.
            passo = (
                "É um convite ainda não ativado: revogue e depois desvincule."
                if _convite_pendente(outra_conta)
                else "Desvincule essa conta primeiro."
            )
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "Esta Pessoa já está vinculada a outra conta "
                f"({outra_conta.email or outra_conta.nome}). {passo}",
            )
        if app_user.status == REVOKED_USER_STATUS:
            passo = "desvincule a Pessoa e " if nova == antiga else ""
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "Esta conta foi revogada e não pode ser ligada. "
                f"Para dar acesso de novo, {passo}convide com outro e-mail.",
            )
    if nova == antiga:
        return
    if antiga is not None and app_user.status != REVOKED_USER_STATUS:
        # Trocar ou desligar não contorna o bloqueio de revogar um líder. A conta já
        # revogada não dá acesso, e a Pessoa precisa ficar livre para o convite certo.
        lidera = db.execute(
            select(Celula.id)
            .where(
                Celula.igreja_id == igreja_uuid,
                Celula.lider_id == antiga,
                Celula.ativo.is_(True),
            )
            .limit(1)
        ).scalar_one_or_none()
        if lidera is not None:
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "Revogue o convite antes de desvincular a Pessoa"
                if _convite_pendente(app_user)
                else "Transfira ou encerre a liderança antes de alterar o vínculo",
            )

    app_user.pessoa_id = nova
    sync_role_after_activation(db, app_user=app_user)
    for operacao, pessoa_id in (("desvincular", antiga), ("vincular", nova)):
        if pessoa_id is not None:
            db.execute(
                text(
                    "insert into team_pessoa_eventos"
                    "(igreja_id, actor_id, usuario_id, pessoa_id, operacao) "
                    "values (:igreja, :ator, :usuario, :pessoa, :operacao)"
                ),
                {
                    "igreja": igreja_uuid,
                    "ator": uuid.UUID(current_user.app_user_id),
                    "usuario": usuario_id,
                    "pessoa": pessoa_id,
                    "operacao": operacao,
                },
            )


@router.put("/{usuario_id}/roles", response_model=RolesResponse)
@choque_vira_aviso
def update_roles(
    usuario_id: str,
    payload: RolesRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_role(["admin"])),
) -> RolesResponse:
    """Substitui apenas papéis editáveis e deriva ``lider_celula`` da célula.

    Removing/demoting the last *active* admin of the tenant is blocked (409) so a
    church is never left without an administrator; revoked admins don't count
    toward that floor (mirrors the revoke guard). O cliente deve omitir
    ``lider_celula``: se a Pessoa lidera célula ativa, o backend o preserva ou
    adiciona; se não lidera, tentar incluí-lo manualmente retorna 409 e uma
    gravação explícita remove eventual papel legado divergente.
    """
    igreja_uuid = uuid.UUID(current_user.igreja_id)

    try:
        user_uuid = uuid.UUID(usuario_id)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Usuário não encontrado"
        ) from exc

    # Ordem das travas em _lock_target_identity. Além de serializar o piso do
    # último admin, a da Igreja faz set_dono observar sempre a mesma versão das
    # roles/status deste acesso.
    _lock_admin_floor(db, igreja_uuid, share=True)
    app_user = db.execute(
        select(AppUser).where(
            AppUser.id == user_uuid, AppUser.igreja_id == igreja_uuid
        )
    ).scalar_one_or_none()
    if app_user is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Usuário não encontrado"
        )
    app_user = _lock_target_identity(
        db, igreja_id=igreja_uuid, app_user=app_user
    )

    requested_roles = set(payload.papeis)
    leads_active_cell = False
    if getattr(app_user, "pessoa_id", None) is not None:
        leads_active_cell = (
            db.execute(
                select(Celula.id)
                .where(
                    Celula.igreja_id == igreja_uuid,
                    Celula.lider_id == app_user.pessoa_id,
                    Celula.ativo.is_(True),
                )
                .limit(1)
            ).scalar_one_or_none()
            is not None
        )
    if leads_active_cell:
        effective_access = resolve_effective_access(
            db,
            igreja_id=igreja_uuid,
            pessoa_id=app_user.pessoa_id,
        )
        if str(effective_access.id) != str(app_user.id):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="A liderança ativa pertence a outro acesso da pessoa",
            )
    if "lider_celula" in requested_roles and not leads_active_cell:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="O papel líder de célula é derivado de uma liderança ativa",
        )
    new_roles = requested_roles - {"lider_celula"}
    if leads_active_cell:
        new_roles.add("lider_celula")
    if not new_roles:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="O usuário precisa manter ao menos um papel efetivo",
        )
    admin_ids = _active_admin_user_ids(db, igreja_uuid)
    # Block if this user is the last *active* admin and the new roles drop admin.
    # A revoked admin keeps its admin user_role but doesn't count toward the
    # administrator floor, so it's excluded here too (mirrors the revoke guard).
    if (
        user_uuid in admin_ids
        and ADMIN_ROLE not in new_roles
        and len(admin_ids) <= 1
    ):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Não é possível remover/rebaixar o último administrador",
        )

    current_roles = db.execute(
        select(UserRole)
        .where(
            UserRole.user_id == user_uuid,
            UserRole.igreja_id == igreja_uuid,
        )
        .with_for_update()
    ).scalars().all()
    current_by_role = {r.papel: r for r in current_roles}

    # Drop roles no longer present.
    for role, row in current_by_role.items():
        if role not in new_roles:
            db.delete(row)
    # Add newly granted roles.
    for role in new_roles:
        if role not in current_by_role:
            db.add(
                UserRole(igreja_id=igreja_uuid, user_id=user_uuid, papel=role)
            )

    # #4: se o DONO perdeu o papel admin, a igreja fica sem dono — um dono_id
    # velho daria acesso à Assinatura a quem não é mais admin. O master reatribui.
    if ADMIN_ROLE not in new_roles:
        igreja = db.get(Igreja, igreja_uuid)
        if igreja is not None and igreja.dono_id == user_uuid:
            igreja.dono_id = None

    db.commit()

    return RolesResponse(usuarioId=str(user_uuid), papeis=sorted(new_roles))


@router.post("/{usuario_id}/resend", response_model=InviteResponse)
def resend_invite(
    usuario_id: str,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_role(["admin"])),
    mailer: BrevoClient = Depends(get_brevo_client),
    clerk: ClerkClient = Depends(get_clerk_client),
) -> InviteResponse:
    """Re-send the activation email to an existing member (best-effort).

    For an invited (convidado) user whose activation e-mail did not arrive. The
    send is best-effort: emailEnviado=false when the provider fails, so the
    invite can be re-sent again without side effects.
    """

    try:
        user_uuid = uuid.UUID(usuario_id)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Usuário não encontrado"
        ) from exc

    app_user = db.execute(
        select(AppUser).where(AppUser.id == user_uuid)
    ).scalar_one_or_none()
    if app_user is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Usuário não encontrado"
        )

    if not _convite_pendente(app_user):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Somente convites pendentes podem ser reenviados",
        )

    email_sent = False
    try:
        mailer.send_invite(
            to_email=app_user.email,
            nome=app_user.nome,
            activation_link=_activation_link(app_user.id, clerk),
        )
        email_sent = True
    except BrevoError:
        logger.warning("Resend invite: activation email failed to send")

    return InviteResponse(
        usuarioId=str(app_user.id),
        status=app_user.status or "convidado",
        emailEnviado=email_sent,
    )


@router.delete("/{usuario_id}", response_model=RevokeResponse)
@choque_vira_aviso
def revoke_member(
    usuario_id: str,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(require_role(["admin"])),
) -> RevokeResponse:
    """Revoke a member's access (RF-04 / US-03). Soft: status -> 'revogado'.

    The app_user row is kept for auditability; access is blocked at auth time
    (get_current_user and /auth/login both reject a revoked app_user). The panel
    session is a PastorAI-issued JWT (not a Clerk session), so the status gate is
    what enforces revocation — there is no live Clerk session created at login to
    revoke. Revoking the last *active* admin is blocked (409) so the church is
    never left without an administrator. A cross-tenant id is invisible under RLS
    and returns 404 (S4: never reveal existence). Already-revoked is idempotent.
    """
    igreja_uuid = uuid.UUID(current_user.igreja_id)

    try:
        user_uuid = uuid.UUID(usuario_id)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Usuário não encontrado"
        ) from exc

    # Mesma ordem de update_roles.
    _lock_admin_floor(db, igreja_uuid, share=True)
    app_user = db.execute(
        select(AppUser).where(
            AppUser.id == user_uuid, AppUser.igreja_id == igreja_uuid
        )
    ).scalar_one_or_none()
    if app_user is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Usuário não encontrado"
        )

    app_user = _lock_target_identity(
        db, igreja_id=igreja_uuid, app_user=app_user
    )

    if app_user.status == REVOKED_USER_STATUS:
        return RevokeResponse(usuarioId=str(user_uuid), status=REVOKED_USER_STATUS)

    # Cortar um convite pendente não tira o líder do painel.
    if getattr(app_user, "pessoa_id", None) is not None and not _convite_pendente(app_user):
        leads_active = db.execute(
            select(Celula.id)
            .where(
                Celula.igreja_id == igreja_uuid,
                Celula.lider_id == app_user.pessoa_id,
                Celula.ativo.is_(True),
            )
            .limit(1)
        ).scalar_one_or_none()
        if leads_active is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    "Transfira ou encerre a liderança da célula antes de "
                    "revogar este acesso"
                ),
            )

    active_admins = _active_admin_user_ids(db, igreja_uuid)
    if user_uuid in active_admins and len(active_admins) <= 1:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Não é possível revogar o último administrador",
        )

    app_user.status = REVOKED_USER_STATUS
    igreja = db.get(Igreja, igreja_uuid)
    if igreja is not None and igreja.dono_id == user_uuid:
        igreja.dono_id = None
    db.commit()

    return RevokeResponse(usuarioId=str(user_uuid), status=REVOKED_USER_STATUS)
