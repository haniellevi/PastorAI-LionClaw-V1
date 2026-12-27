"""Pipeline router — person state machine (F2) and fonovisita action.

Endpoints:
  - GET  /pipeline             paginated people with their stage (feeds the
                               ganhar/consolidar screens)
  - PUT  /pipeline             move a person's etapa/subetapa respecting F2
  - POST /pipeline/fonovisita  queue a fonovisita work item for a person

The promotion criteria are enforced *before* writing (a visitante cannot be
promoted past "ganhar" without 3+ attendances or a decision). The database
trigger `trg_promote_pipeline` may still auto-advance on write; we refresh and
return the resulting state.
"""

from __future__ import annotations

import datetime as dt
import logging
import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import and_, case, false, func, or_, select
from sqlalchemy.orm import Session

from app.db.models import (
    AppUser,
    Celula,
    CelulaMembro,
    Consolidacao,
    ConsolidacaoEtapa,
    Conversation,
    Pessoa,
    WorkQueueItem,
)
from app.db.session import get_db
from app.deps import CurrentUser, get_current_user, resolve_actor_pessoa_id
from app.domain.consolidation import (
    CONSOLIDATION_ROLES,
    can_conclude,
    compute_progresso,
    is_valid_etapa,
    pending_mandatory,
)
from app.domain.pipeline import (
    ETAPAS_AVANCADAS,
    PIPELINE_PROMOTE_ROLES,
    PIPELINE_TENANT_WIDE_ROLES,
    PIPELINE_WRITE_ROLES,
    VALID_ETAPAS,
    validate_transition,
)
from app.routers._common import Page, PaginationParams
from app.services.consolidacao_convites import (
    current_convites_marco,
    obsolete_pending_for_consolidacao,
)
from app.routers.contacts import (
    ContactOut,
    _active_leader_ids,
    _person_search_filters,
)

from app.services import jornada

logger = logging.getLogger("pastorai.pipeline")

router = APIRouter(tags=["pipeline"])

def _pipeline_scope_filters(
    db: Session,
    current_user: CurrentUser,
    *,
    allow_own_person: bool,
) -> list:
    """Return row predicates for the authenticated actor's pipeline scope.

    Wide roles keep the complete explicit tenant view. Restricted reads are
    the union of the actor's own Pessoa, active members of an active cell they
    lead, and (for operadores) Pessoas whose tenant Conversation is currently
    assigned to their AppUser. Writes omit the own-Pessoa convenience but use
    the same capability predicates. An empty union fails closed.
    """

    igreja_id = uuid.UUID(current_user.igreja_id)
    tenant_filter = Pessoa.igreja_id == igreja_id
    # Equivalent to ``IS NULL`` while preserving the legacy pipeline SQL
    # contract that reserves the literal ``IS NULL`` check for etapa=ganhar.
    active_filter = Pessoa.arquivada_em.is_not_distinct_from(None)
    pipeline_filter = Pessoa.sem_interesse.is_(False)

    if current_user.has_any_role(PIPELINE_TENANT_WIDE_ROLES):
        return [tenant_filter, active_filter, pipeline_filter]

    actor_pessoa_id = resolve_actor_pessoa_id(db, current_user)
    actor_id = uuid.UUID(actor_pessoa_id) if actor_pessoa_id else None
    visible = []

    if allow_own_person and actor_id is not None:
        visible.append(Pessoa.id == actor_id)

    if "lider_celula" in current_user.roles and actor_id is not None:
        membro_da_celula_liderada = (
            select(CelulaMembro.id)
            .join(Celula, Celula.id == CelulaMembro.celula_id)
            .where(
                CelulaMembro.igreja_id == igreja_id,
                CelulaMembro.pessoa_id == Pessoa.id,
                CelulaMembro.ativo.is_(True),
                Celula.igreja_id == igreja_id,
                Celula.ativo.is_(True),
                Celula.lider_id == actor_id,
            )
            .correlate(Pessoa)
            .exists()
        )
        visible.append(membro_da_celula_liderada)

    if "operador" in current_user.roles:
        conversa_atribuida = (
            select(Conversation.id)
            .where(
                Conversation.igreja_id == igreja_id,
                Conversation.pessoa_id == Pessoa.id,
                Conversation.assumido_por
                == uuid.UUID(current_user.app_user_id),
            )
            .correlate(Pessoa)
            .exists()
        )
        visible.append(conversa_atribuida)

    return [
        tenant_filter,
        active_filter,
        pipeline_filter,
        or_(*visible) if visible else false(),
    ]


def _ganhar_new_filter():
    """Match frontend ``classifyGanhar``: explicit substage precedes attendance."""
    return case(
        (Pessoa.subetapa == "novo_contato", True),
        (Pessoa.subetapa == "visitante", False),
        else_=func.coalesce(Pessoa.presencas_celula, 0) <= 0,
    )


def _build_pipeline_read_filters(
    db: Session,
    current_user: CurrentUser,
    *,
    etapa: str | None,
    q: str | None,
) -> list:
    """Build scoped, search-filtered predicates for pipeline read endpoints."""
    etapa_clause = None
    if etapa is not None:
        normalized = etapa.strip().lower()
        if normalized not in VALID_ETAPAS:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"etapa inválida: {etapa}",
            )
        etapa_clause = (
            or_(Pessoa.etapa.is_(None), Pessoa.etapa == normalized)
            if normalized == "ganhar"
            else Pessoa.etapa == normalized
        )

    # Keep the established top-level ``sem_interesse AND etapa`` shape while
    # making tenant/eligibility/role scope inseparable from the base predicate.
    # ``self_group`` avoids SQLAlchemy flattening the scope into an extra
    # top-level clause (a structural contract covered by test_pipeline_csim).
    scoped_visibility = and_(
        *_pipeline_scope_filters(db, current_user, allow_own_person=True),
    ).self_group()
    filters: list = [scoped_visibility, *_person_search_filters(q)]
    if etapa_clause is not None:
        filters.append(etapa_clause)
    return filters


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------
class PipelineUpdateRequest(BaseModel):
    pessoaId: str = Field(min_length=1)  # noqa: N815
    etapa: str
    subetapa: str | None = None

    @field_validator("pessoaId")
    @classmethod
    def _uuid(cls, value: str) -> str:
        try:
            uuid.UUID(value)
        except (ValueError, AttributeError) as exc:
            raise ValueError("pessoaId inválido") from exc
        return value

    @field_validator("etapa")
    @classmethod
    def _etapa(cls, value: str) -> str:
        value = value.strip().lower()
        if value not in VALID_ETAPAS:
            raise ValueError(f"etapa inválida: {value}")
        return value


class PipelineUpdateResponse(BaseModel):
    status: str
    pessoaId: str  # noqa: N815
    etapa: str | None = None
    subetapa: str | None = None
    tipo: str | None = None


class FonovisitaRequest(BaseModel):
    pessoaId: str = Field(min_length=1)  # noqa: N815
    contexto: str | None = Field(default=None, max_length=400)

    @field_validator("pessoaId")
    @classmethod
    def _uuid(cls, value: str) -> str:
        try:
            uuid.UUID(value)
        except (ValueError, AttributeError) as exc:
            raise ValueError("pessoaId inválido") from exc
        return value


class FonovisitaResponse(BaseModel):
    status: str
    itemId: str  # noqa: N815


class AssignConsolidadorRequest(BaseModel):
    consolidacaoId: str = Field(min_length=1)  # noqa: N815
    responsavelId: str = Field(min_length=1)  # noqa: N815

    @field_validator("consolidacaoId", "responsavelId")
    @classmethod
    def _uuid(cls, value: str) -> str:
        try:
            uuid.UUID(value)
        except (ValueError, AttributeError) as exc:
            raise ValueError("identificador inválido") from exc
        return value


class AssignConsolidadorResponse(BaseModel):
    status: str
    consolidacaoId: str  # noqa: N815
    responsavelId: str  # noqa: N815


class AdvanceStageRequest(BaseModel):
    consolidacaoId: str = Field(min_length=1)  # noqa: N815
    etapa: str | None = None
    concluir: bool = False

    @field_validator("consolidacaoId")
    @classmethod
    def _uuid(cls, value: str) -> str:
        try:
            uuid.UUID(value)
        except (ValueError, AttributeError) as exc:
            raise ValueError("consolidacaoId inválido") from exc
        return value

    @field_validator("etapa")
    @classmethod
    def _etapa(cls, value: str | None) -> str | None:
        if value is None:
            return None
        value = value.strip().lower()
        if not is_valid_etapa(value):
            raise ValueError(f"etapa inválida: {value}")
        return value


class AdvanceStageResponse(BaseModel):
    status: str
    consolidacaoId: str  # noqa: N815
    progresso: int
    concluida: bool
    etapasPendentes: list[str]  # noqa: N815


class PipelineSummaryOut(BaseModel):
    """Aggregate counts for the Ganhar/pipeline entry funnel."""

    total: int
    novosContatos: int  # noqa: N815
    visitantesSemCelula: int  # noqa: N815
    visitantesComDecisao: int  # noqa: N815


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------
@router.get("/pipeline", response_model=Page[ContactOut])
def list_pipeline(
    pagination: PaginationParams = Depends(),
    q: Annotated[str | None, Query(max_length=120)] = None,
    group: Annotated[
        Literal["novos-contatos", "visitantes"] | None, Query()
    ] = None,
    etapa: Annotated[str | None, Query()] = None,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(get_current_user),
) -> Page[ContactOut]:
    """Return people with their stage, optionally filtered by etapa.

    CSIM (``sem_interesse=True``) está FORA da Visão/Jornada G12: nunca aparece
    no pipeline, espelhando ``dashboard.overview`` (porEtapa). Fecha a dívida do
    PR #103 — a regra passa a valer no backend, não só no filtro client-side.

    ``etapa`` NULL conta como "ganhar" (entrada do funil): criadores (POST
    /contacts, convite) nunca gravam etapa explicitamente, e o trigger
    ``fn_promote_pipeline`` já trata NULL como "ganhar" para promoção — igual
    ``dashboard.overview`` (porEtapa) já fazia. Sem esse OR, essas pessoas eram
    contadas no dashboard mas nunca apareciam na tela Ganhar (PIPE-1).
    """

    filters = _build_pipeline_read_filters(db, current_user, etapa=etapa, q=q)
    if group is not None:
        is_new = _ganhar_new_filter()
        filters.append(is_new if group == "novos-contatos" else ~is_new)

    total = db.execute(
        select(func.count()).select_from(Pessoa).where(*filters)
    ).scalar_one()
    rows = db.execute(
        select(Pessoa)
        .where(*filters)
        .order_by(Pessoa.created_at.desc(), Pessoa.id.desc())
        .offset(pagination.offset)
        .limit(pagination.limit)
    ).scalars().all()

    leader_ids = _active_leader_ids(
        db, [p.id for p in rows], uuid.UUID(current_user.igreja_id)
    )
    return Page[ContactOut](
        items=[
            ContactOut.from_model(p, lider_de_celula=str(p.id) in leader_ids)
            for p in rows
        ],
        page=pagination.page,
        pageSize=pagination.page_size,
        total=int(total),
    )


@router.get("/pipeline/summary", response_model=PipelineSummaryOut)
def pipeline_summary(
    etapa: Annotated[str | None, Query()] = None,
    q: Annotated[str | None, Query(max_length=120)] = None,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(get_current_user),
) -> PipelineSummaryOut:
    """Return scoped aggregate counts for the pipeline without paging all rows."""

    filters = _build_pipeline_read_filters(db, current_user, etapa=etapa, q=q)
    is_new = _ganhar_new_filter()
    counts = db.execute(
        select(
            func.count().label("pipeline_total"),
            func.count().filter(is_new).label("pipeline_new"),
            func.count()
            .filter(~is_new, Pessoa.celula_id.is_(None))
            .label("pipeline_unlinked"),
            func.count()
            .filter(~is_new, Pessoa.aceitou_jesus.is_(True))
            .label("pipeline_decisions"),
        )
        .select_from(Pessoa)
        .where(*filters)
    ).one()
    return PipelineSummaryOut(
        total=int(counts.pipeline_total or 0),
        novosContatos=int(counts.pipeline_new or 0),
        visitantesSemCelula=int(counts.pipeline_unlinked or 0),
        visitantesComDecisao=int(counts.pipeline_decisions or 0),
    )


@router.put("/pipeline", response_model=PipelineUpdateResponse)
def update_pipeline(
    payload: PipelineUpdateRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(get_current_user),
) -> PipelineUpdateResponse:
    """Move a person along the pipeline, enforcing F2 promotion rules."""

    if not current_user.has_any_role(PIPELINE_PROMOTE_ROLES):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Você não tem permissão para mover pessoas na jornada",
        )

    avancada = payload.etapa in ETAPAS_AVANCADAS
    if avancada:
        jornada.autorizar(db, current_user, escrita=True)

    consulta = select(Pessoa).where(
        Pessoa.id == uuid.UUID(payload.pessoaId),
        *_pipeline_scope_filters(db, current_user, allow_own_person=False),
    )
    if avancada:
        consulta = consulta.with_for_update().execution_options(populate_existing=True)
    pessoa = db.execute(consulta).scalar_one_or_none()
    if pessoa is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Pessoa não encontrada"
        )

    result = validate_transition(
        current_tipo=pessoa.tipo,
        current_etapa=pessoa.etapa,
        target_etapa=payload.etapa,
        target_subetapa=payload.subetapa,
        presencas_celula=pessoa.presencas_celula,
        aceitou_jesus=pessoa.aceitou_jesus,
        autorizou_etapa_avancada=avancada,
    )
    if not result.allowed:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=result.reason
        )

    pessoa.etapa = payload.etapa
    if payload.subetapa is not None:
        pessoa.subetapa = payload.subetapa
    db.flush()  # fires trg_promote_pipeline; may auto-advance further
    db.refresh(pessoa)
    db.commit()

    return PipelineUpdateResponse(
        status="updated",
        pessoaId=str(pessoa.id),
        etapa=pessoa.etapa,
        subetapa=pessoa.subetapa,
        tipo=pessoa.tipo,
    )


class LiderMinisterialInput(BaseModel):
    liderId: uuid.UUID  # noqa: N815


@router.get("/pipeline/jornada/pessoas")
def listar_jornada(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[CurrentUser, Depends(get_current_user)],
    q: Annotated[str, Query(max_length=100)] = "",
    lideres: bool = False,
):
    return [dict(row) for row in jornada.pessoas(db, user, q, lideres=lideres)]


@router.put("/pipeline/jornada/pessoas/{pessoa_id}/lider")
def definir_lider_ministerial(
    pessoa_id: uuid.UUID,
    payload: LiderMinisterialInput,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[CurrentUser, Depends(get_current_user)],
):
    return jornada.definir_lider(db, user, pessoa_id, payload.liderId)


@router.post("/pipeline/fonovisita", response_model=FonovisitaResponse)
def queue_fonovisita(
    payload: FonovisitaRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(get_current_user),
) -> FonovisitaResponse:
    """Create (or refresh) an open 'fonovisita' work item for a person.

    Idempotent per person: an already-open fonovisita item is reused and its
    context updated instead of creating a duplicate.
    """

    if not current_user.has_any_role(PIPELINE_WRITE_ROLES):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Você não tem permissão para registrar fonovisita",
        )

    pessoa = db.execute(
        select(Pessoa).where(
            Pessoa.id == uuid.UUID(payload.pessoaId),
            *_pipeline_scope_filters(db, current_user, allow_own_person=False),
        )
    ).scalar_one_or_none()
    if pessoa is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Pessoa não encontrada"
        )

    contexto = payload.contexto or f"Fonovisita para {pessoa.nome}"

    existing = db.execute(
        select(WorkQueueItem).where(
            WorkQueueItem.pessoa_id == pessoa.id,
            WorkQueueItem.tipo == "fonovisita",
            WorkQueueItem.status.in_(["aberto", "assumido"]),
        )
        .limit(1)
    ).scalar_one_or_none()

    if existing is not None:
        existing.contexto = contexto
        db.flush()
        db.refresh(existing)
        db.commit()
        return FonovisitaResponse(status="updated", itemId=str(existing.id))

    # Nenhum botão fecharia a pendência nova. Vem depois da busca acima porque confirmar
    # grava a etapa e fecha a pendência de uma vez: quem não a achou já vê a etapa.
    ja_confirmada = db.execute(
        select(ConsolidacaoEtapa.id)
        .join(Consolidacao, Consolidacao.id == ConsolidacaoEtapa.consolidacao_id)
        .where(
            Consolidacao.igreja_id == pessoa.igreja_id,
            Consolidacao.pessoa_id == pessoa.id,
            Consolidacao.abandonada_em.is_(None),
            ConsolidacaoEtapa.etapa == "fonovisita",
            ConsolidacaoEtapa.concluida.is_(True),
        )
        .limit(1)
    ).scalar_one_or_none()
    if ja_confirmada is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Esta fonovisita já foi confirmada. Atualize a tela.",
        )

    item = WorkQueueItem(
        igreja_id=uuid.UUID(current_user.igreja_id),
        tipo="fonovisita",
        titulo=f"Fonovisita: {pessoa.nome}",
        contexto=contexto,
        pessoa_id=pessoa.id,
        status="aberto",
        prioridade=2,
    )
    db.add(item)
    db.flush()
    db.refresh(item)
    db.commit()
    return FonovisitaResponse(status="created", itemId=str(item.id))


@router.post("/pipeline/assign-consolidador", response_model=AssignConsolidadorResponse)
def assign_consolidador(
    payload: AssignConsolidadorRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(get_current_user),
) -> AssignConsolidadorResponse:
    """Assign the responsible consolidador to a consolidation (delta-018).

    Setting `responsavel_id` is what later enables that user (and only that
    user) to confirm stages via /pipeline/advance-stage. The assigner's role
    gates this management action; the destination may hold any accumulated
    roles, but must be an active account in the same tenant.
    """

    if not current_user.has_any_role(CONSOLIDATION_ROLES):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Você não tem permissão para atribuir consolidador",
        )

    igreja_id = uuid.UUID(current_user.igreja_id)
    # CAP55b R-05(b): com a chave de convites FECHADA a rota é a legada, sem
    # trava nova e sem tocar a tabela de convites. ABERTA: trava a consolidação
    # e encerra o convite pendente dela como `obsoleta` na mesma transação,
    # mesmo que o responsável não mude. Resposta, papéis e destino iguais.
    convites_abertos = current_convites_marco() is not None
    consolidacao_stmt = select(Consolidacao).where(
        Consolidacao.id == uuid.UUID(payload.consolidacaoId),
        Consolidacao.igreja_id == igreja_id,
    )
    if convites_abertos:
        consolidacao_stmt = consolidacao_stmt.with_for_update()
    consolidacao = db.execute(consolidacao_stmt).scalar_one_or_none()
    if consolidacao is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Consolidação não encontrada",
        )

    responsavel = db.execute(
        select(AppUser).where(
            AppUser.id == uuid.UUID(payload.responsavelId),
            AppUser.igreja_id == igreja_id,
            or_(AppUser.status.is_(None), AppUser.status == "ativo"),
        )
    ).scalar_one_or_none()
    if responsavel is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Responsável não encontrado",
        )

    consolidacao.responsavel_id = responsavel.id
    if convites_abertos:
        obsolete_pending_for_consolidacao(
            db, igreja_id=igreja_id, consolidacao_id=consolidacao.id
        )
    db.flush()
    db.refresh(consolidacao)
    db.commit()

    return AssignConsolidadorResponse(
        status="assigned",
        consolidacaoId=str(consolidacao.id),
        responsavelId=str(consolidacao.responsavel_id),
    )


@router.post("/pipeline/advance-stage", response_model=AdvanceStageResponse)
def advance_stage(
    payload: AdvanceStageRequest,
    db: Session = Depends(get_db),
    current_user: CurrentUser = Depends(get_current_user),
) -> AdvanceStageResponse:
    """Confirm an individual-track stage or conclude the consolidation.

    Identity gate (delta-018): only the consolidation's responsavel_id may
    confirm a stage or conclude — everyone else gets 403. Concluding is blocked
    (409) while any mandatory stage is still pending. Progress reflects the
    confirmed mandatory stages. Confirming `fonovisita` also resolves the
    person's open fonovisita queue items, in the same transaction.
    """

    if payload.etapa is None and not payload.concluir:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Informe etapa para confirmar ou concluir=true",
        )

    consolidacao = db.execute(
        select(Consolidacao)
        .where(Consolidacao.id == uuid.UUID(payload.consolidacaoId))
        .with_for_update()
    ).scalar_one_or_none()
    if consolidacao is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Consolidação não encontrada",
        )

    # Identity gate: only the assigned consolidador may act (delta-018).
    if (
        consolidacao.responsavel_id is None
        or str(consolidacao.responsavel_id) != current_user.app_user_id
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Apenas o consolidador responsável pode confirmar etapas",
        )

    if consolidacao.concluida:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Consolidação já concluída",
        )

    # W3.2A: consolidação ABANDONADA (Pessoa arquivada) não pode avançar nem
    # ser concluída — revisão externa PR#163. A linha já está travada
    # (with_for_update acima), serializando contra archive_pessoa.
    if consolidacao.abandonada_em is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Consolidação abandonada (pessoa arquivada) não pode ser avançada",
        )

    # Confirm the requested stage (idempotent per stage name).
    if payload.etapa is not None:
        etapa_row = db.execute(
            select(ConsolidacaoEtapa).where(
                ConsolidacaoEtapa.consolidacao_id == consolidacao.id,
                ConsolidacaoEtapa.etapa == payload.etapa,
            )
        ).scalar_one_or_none()
        if etapa_row is None:
            etapa_row = ConsolidacaoEtapa(
                igreja_id=uuid.UUID(current_user.igreja_id),
                consolidacao_id=consolidacao.id,
                etapa=payload.etapa,
            )
            db.add(etapa_row)
        etapa_row.concluida = True
        etapa_row.confirmada_por = uuid.UUID(current_user.app_user_id)
        etapa_row.confirmada_em = dt.datetime.now(dt.timezone.utc)
        db.flush()
        if payload.etapa == "fonovisita":
            _resolve_fonovisita_queue_items(db, consolidacao)

    confirmed = db.execute(
        select(ConsolidacaoEtapa.etapa).where(
            ConsolidacaoEtapa.consolidacao_id == consolidacao.id,
            ConsolidacaoEtapa.concluida.is_(True),
        )
    ).scalars().all()
    confirmed_set = {e for e in confirmed if e}

    consolidacao.progresso = compute_progresso(confirmed_set)

    if payload.concluir:
        if not can_conclude(confirmed_set):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "error": "pending_stages",
                    "message": "Há etapas obrigatórias pendentes",
                    "etapasPendentes": sorted(pending_mandatory(confirmed_set)),
                },
            )
        consolidacao.concluida = True
        consolidacao.progresso = 100

    db.flush()
    db.refresh(consolidacao)
    db.commit()

    return AdvanceStageResponse(
        status="concluded" if consolidacao.concluida else "advanced",
        consolidacaoId=str(consolidacao.id),
        progresso=consolidacao.progresso,
        concluida=consolidacao.concluida,
        etapasPendentes=sorted(pending_mandatory(confirmed_set)),
    )


def _resolve_fonovisita_queue_items(db: Session, consolidacao: Consolidacao) -> None:
    """Encerra as pendências de fonovisita da pessoa quando a etapa é confirmada.

    São a que nasceu com a consolidação e a avulsa de ``queue_fonovisita``: cada
    pessoa só tem uma consolidação aberta. ``NULL`` é um estado legado aceito pela
    listagem da fila. Trava por id, já com a consolidação travada: a mesma ordem de
    ``pessoa_offboarding_service.archive_pessoa``.
    """

    items = db.execute(
        select(WorkQueueItem)
        .where(
            WorkQueueItem.igreja_id == consolidacao.igreja_id,
            WorkQueueItem.pessoa_id == consolidacao.pessoa_id,
            WorkQueueItem.tipo == "fonovisita",
            or_(
                WorkQueueItem.status.is_(None),
                WorkQueueItem.status.in_(["aberto", "assumido"]),
            ),
        )
        .order_by(WorkQueueItem.id)
        .with_for_update()
    ).scalars().all()
    for item in items:
        item.status = "resolvido"
