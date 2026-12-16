"""Enviar (CAP58c E4): só o detalhe v1 de leitura.

As coleções ``GET /enviar/pessoas`` e ``GET /enviar/historico`` continuam
inexistentes (404) enquanto UV/CD faltarem. O POST de decisões é E5 e não
existe aqui.
"""
from uuid import UUID

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.db.session import get_db
from app.deps import CurrentUser, require_central
from app.services import enviar_detalhe as service

router = APIRouter(prefix="/enviar", tags=["enviar"])


@router.get("/pessoas/{pessoa_id}/avaliacoes")
def detalhe_avaliacoes(
    pessoa_id: UUID,
    db: Session = Depends(get_db),
    user: CurrentUser = Depends(require_central),
) -> dict:
    return service.carregar_detalhe(db, user, pessoa_id)
