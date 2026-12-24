"""Enviar (CAP58c E4 e E5): detalhe v1 de uma pessoa e registro de decisão.

As coleções ``GET /enviar/pessoas`` e ``GET /enviar/historico`` continuam
inexistentes (404) enquanto UV/CD faltarem.
"""
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, ConfigDict, ValidationError, model_validator
from sqlalchemy.orm import Session

from app.db.session import get_db
from app.deps import CurrentUser, require_central
from app.services import enviar_decisoes, enviar_detalhe

router = APIRouter(prefix="/enviar", tags=["enviar"])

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
