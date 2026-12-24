"""Gestão web sensível de responsabilidade; nenhum caller WhatsApp."""
from datetime import date
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict, StringConstraints
from sqlalchemy.orm import Session
from app.config import get_settings
from app.db.session import get_db
from app.deps import CurrentUser, require_role
from app.routers._common import choque_vira_aviso
from app.services import responsabilidades as service

router = APIRouter(prefix='/responsabilidades', tags=['responsabilidades'])
Setor = Literal['atendimento','consolidacao','central_celulas','universidade_vida',
                'capacitacao_destino','agenda','conhecimento_oficial']


class AtribuicaoInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    pessoa_id: UUID
    setor: Setor
    inicio: date
    fim: date | None = None


class EncerramentoInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    fim: date


class RetificacaoInput(BaseModel):
    """Anulação auditada; hora e autor vêm do servidor, nunca do cliente."""
    model_config = ConfigDict(extra='forbid')
    motivo: Annotated[str, StringConstraints(strip_whitespace=True, min_length=10, max_length=500)]
    correcao: AtribuicaoInput | None = None


ESCRITA_FECHADA = ('O registro de responsabilidades ainda não foi habilitado. '
                   'A consulta continua disponível.')


def _exigir_escrita_habilitada() -> None:
    """Capacidade de escrita fechada no servidor (503) até a ativação nominal.

    Chamada depois da validação do corpo e do papel do token, antes de qualquer
    acesso ao banco. Mesmo padrão de CELULAS_REQUESTS_ENABLED.
    """
    if not get_settings().responsabilidades_escrita_enabled:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, ESCRITA_FECHADA)


# ``ciente_anulacao`` é sinal de versão da tela, não autorização: quem não o envia
# (aba aberta antes da retificação) não sabe marcar linha anulada, então não a recebe
# na listagem nem tem escrita oferecida. Papel e tenant continuam valendo iguais.
@router.get('/capacidades')
def capacidades(ciente_anulacao: bool = False, db: Session = Depends(get_db),
                user: CurrentUser = Depends(require_role(['pastor']))):
    """Estado explícito para a UI; não depende de haver linhas na listagem."""
    aberta = get_settings().responsabilidades_escrita_enabled and ciente_anulacao
    return service.capacidades(db, user, escrita_habilitada=aberta)


@router.get('')
def listar(em: date | None = None, setor: Setor | None = None,
           limit: int = Query(50,ge=1,le=100), offset: int = Query(0,ge=0),
           ciente_anulacao: bool = False,
           db: Session = Depends(get_db), user: CurrentUser = Depends(require_role(['pastor']))):
    return service.listar(db,user,em=em,setor=setor,limit=limit,offset=offset,
                          ciente_anulacao=ciente_anulacao)


@router.post('', status_code=201)
@choque_vira_aviso
def atribuir(payload: AtribuicaoInput, db: Session = Depends(get_db),
             user: CurrentUser = Depends(require_role(['pastor']))):
    _exigir_escrita_habilitada()
    result = service.atribuir(db,user,payload)
    db.commit()
    return result


@router.post('/{responsabilidade_id}/encerrar')
def encerrar(responsabilidade_id: UUID, payload: EncerramentoInput,
             db: Session = Depends(get_db), user: CurrentUser = Depends(require_role(['pastor']))):
    _exigir_escrita_habilitada()
    result = service.encerrar(db,user,responsabilidade_id,payload.fim)
    db.commit()
    return result


@router.post('/{responsabilidade_id}/retificar')
@choque_vira_aviso
def retificar(responsabilidade_id: UUID, payload: RetificacaoInput,
              db: Session = Depends(get_db), user: CurrentUser = Depends(require_role(['pastor']))):
    _exigir_escrita_habilitada()
    result = service.retificar(db,user,responsabilidade_id,payload.motivo,payload.correcao)
    db.commit()
    return result
