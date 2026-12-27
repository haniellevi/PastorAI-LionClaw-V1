"""Leituras de Enviar e registro de decisão individual."""
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict, ValidationError, model_validator
from sqlalchemy.orm import Session

from app.db.session import get_db
from app.deps import CurrentUser, require_central
from app.routers import pedidos_lideranca
from app.services import enviar_colecoes, enviar_decisoes, enviar_detalhe

router = APIRouter(prefix="/enviar", tags=["enviar"])
router.include_router(pedidos_lideranca.router)

PEDIDO_INVALIDO = "Pedido inválido. Atualize a página e tente de novo."


class DecisaoInput(BaseModel):
    """Autor, igreja, data e ordem são do servidor; o cliente não os escolhe."""

    model_config = ConfigDict(extra="forbid")

    id: UUID
    decisao: Literal["apto", "nao_apto"]
    origem: Literal["avaliacao", "legado"]
    motivo: str
    retifica_avaliacao_id: UUID | None = None

    @model_validator(mode="wrap")
    @classmethod
    def _sem_devolver_o_motivo(cls, valor, validar):
        # O 422 padrão do FastAPI repete o corpo recebido, com o motivo dentro.
        try:
            return validar(valor)
        except ValidationError:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_CONTENT, PEDIDO_INVALIDO
            ) from None


@router.get("/pessoas/{pessoa_id}/avaliacoes")
def detalhe_avaliacoes(
    pessoa_id: UUID,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(require_central),
) -> dict:
    return enviar_detalhe.carregar_detalhe(db, user, pessoa_id)


@router.post("/pessoas/{pessoa_id}/avaliacoes", status_code=status.HTTP_201_CREATED)
def registrar_avaliacao(
    pessoa_id: UUID,
    pedido: DecisaoInput,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(require_central),
) -> dict:
    decisao = enviar_decisoes.registrar_decisao(db, user, pessoa_id, pedido)
    db.commit()
    return decisao


@router.get("/pessoas")
def listar_pessoas(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[CurrentUser, Depends(require_central)],
    q: str = Query("", max_length=100),
    page: int = Query(1, ge=1, le=1_000_000),
    page_size: int = Query(25, ge=1, le=100),
    grupo: Literal["todos", "aptos", "pendentes"] = "todos",
) -> dict:
    return enviar_colecoes.carregar(db, user, q=q, page=page, page_size=page_size, grupo=grupo)


@router.get("/historico")
def listar_historico(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[CurrentUser, Depends(require_central)],
    q: str = Query("", max_length=100),
    page: int = Query(1, ge=1, le=1_000_000),
    page_size: int = Query(25, ge=1, le=100),
) -> dict:
    return enviar_colecoes.carregar(db, user, q=q, page=page, page_size=page_size)
