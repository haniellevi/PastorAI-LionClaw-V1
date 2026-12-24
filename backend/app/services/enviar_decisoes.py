"""Registro de decisão pastoral em Enviar (CAP58c E5). O commit é da rota.

- Quem pode e o que cabe saem de ``avaliar_escrita``, a mesma regra que a
  leitura publica em ``escrita``. Os dados vêm das mesmas consultas, com trava.
- Só acrescenta linhas em ``enviar_avaliacoes``: não muda ``pessoas``, a
  indicação administrativa nem a liderança, e nunca edita uma decisão anterior.
- Travas: a igreja, o usuário e o papel de quem pede, depois a Pessoa. A igreja
  vem primeiro, como na exclusão de uma igreja; o resto segue Responsabilidades.
  Duas decisões sobre a mesma pessoa se enfileiram na trava da Pessoa; quem
  esperou e encontra uma decisão nova recebe 409 em vez de gravar às cegas.
- Com a igreja presa o registro quase não espera: conta ocupada ou ficha que demora
  viram 409. Assim a outra tela (editar, arquivar, aprovar pedido de célula) conclui
  e as outras fichas da igreja não ficam presas.
- O texto do motivo não vai para log, mensagem de erro nem exceção encadeada.
"""
from __future__ import annotations

from typing import Literal, Protocol
from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError, SQLAlchemyError
from sqlalchemy.orm import Session

from app.deps import CurrentUser
from app.domain.enviar_detalhe import (
    DecisaoRegistrada,
    avaliar_escrita,
    decisao_vigente,
    motivo_canonico,
    opcao_pedida,
    projetar_decisao,
)
from app.services.enviar_detalhe import central_ativa, decisoes_da_pessoa, pessoa_e_ator

_PESSOA_FORA = (
    status.HTTP_422_UNPROCESSABLE_CONTENT,
    "Pessoa arquivada ou CSIM não pode receber avaliação",
)
# Um recado para cada motivo de ``escrita`` fechada.
RECUSA_FECHADA = {
    "pessoa_arquivada": _PESSOA_FORA,
    "pessoa_csim": _PESSOA_FORA,
    "sem_vinculo_pessoa": (
        status.HTTP_403_FORBIDDEN,
        "Vincule seu usuário a um cadastro de pessoa antes de avaliar",
    ),
    "autoavaliacao": (
        status.HTTP_403_FORBIDDEN, "Não é permitido avaliar a própria aptidão"
    ),
    "autor_de_solicitacao_pendente": (
        status.HTTP_403_FORBIDDEN, "Autor da solicitação não pode decidir"
    ),
}
APTO_SEM_EVIDENCIA = (
    "Formação pendente: exige evidências oficiais ou reconhecimento motivado do legado"
)
SEM_LEGADO_VIGENTE = (
    "Não há aptidão legada vigente para reconhecer. Atualize a página e confira o histórico."
)
DECISAO_NAO_ENCONTRADA = "Decisão não encontrada"
MESMO_ID_OUTRO_CONTEUDO = (
    "Esta decisão já foi registrada com outro conteúdo. Atualize a página e confira o histórico."
)
CHEGOU_OUTRA_DECISAO = (
    "Outra decisão sobre esta pessoa acabou de ser registrada. "
    "Atualize a página e confira o histórico antes de registrar de novo."
)
OUTRA_ALTERACAO = "Outra alteração estava em andamento. Tente de novo."
REGISTRO_INDISPONIVEL = "Não foi possível registrar a decisão agora. Tente de novo em instantes."

_SQL_VIGENTE = text(
    """select a.id from enviar_avaliacoes a
    where a.igreja_id = :t and a.pessoa_id = :p order by a.ordem desc limit 1"""
)

# Ordem, data e versão das regras são do banco. ``on conflict``, e sem o limite de
# espera da ficha, porque um erro neste comando faria o próprio PostgreSQL anotar no
# log dele o texto do motivo.
_SQL_GRAVAR = text(
    """set local lock_timeout = 0; insert into enviar_avaliacoes
    (id, igreja_id, pessoa_id, autor_id, decisao, origem, motivo, retifica_avaliacao_id)
    values (:id, :t, :p, :u, :decisao, :origem, :motivo, :retifica)
    on conflict (id) do nothing
    returning ordem, criada_em, versao_regras"""
)


class PedidoDecisao(Protocol):
    id: UUID
    decisao: Literal["apto", "nao_apto"]
    origem: Literal["avaliacao", "legado"]
    motivo: str
    retifica_avaliacao_id: UUID | None


def _conflito(detail: str) -> HTTPException:
    return HTTPException(status.HTTP_409_CONFLICT, detail)


def _invalido(detail: str) -> HTTPException:
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail)


def registrar_decisao(
    db: Session, user: CurrentUser, pessoa_id: UUID, pedido: PedidoDecisao
) -> dict:
    """Grava a decisão, ou devolve a já gravada se for o mesmo pedido repetido."""
    try:
        motivo = motivo_canonico(pedido.motivo)
    except ValueError as exc:
        raise _invalido(str(exc)) from None
    # Nenhuma exceção original segue adiante: a do banco traz os parâmetros.
    try:
        return _registrar(db, user, pessoa_id, pedido, motivo)
    except DBAPIError as exc:
        # Travas cruzadas, ou a conta ou a ficha ocupada por outra tela.
        if getattr(exc.orig, "pgcode", None) in ("40P01", "55P03"):
            raise _conflito(OUTRA_ALTERACAO) from None
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, REGISTRO_INDISPONIVEL
        ) from None
    except (SQLAlchemyError, ValueError, TypeError):
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, REGISTRO_INDISPONIVEL
        ) from None


def _registrar(
    db: Session, user: CurrentUser, pessoa_id: UUID, pedido: PedidoDecisao, motivo: str
) -> dict:
    tenant, usuario = UUID(user.igreja_id), UUID(user.app_user_id)
    corrige = pedido.retifica_avaliacao_id
    central = central_ativa(db, tenant, usuario, travar=True)
    antes = db.execute(_SQL_VIGENTE, {"t": tenant, "p": pessoa_id}).scalar()
    pessoa, ator = pessoa_e_ator(db, tenant, pessoa_id, central["pessoa_id"], travar=True)
    # Consulta nova, já com a trava: enxerga o que foi gravado durante a espera.
    decisoes = decisoes_da_pessoa(db, tenant, pessoa_id)
    por_id = {decisao.id: decisao for decisao in decisoes}

    repetida = por_id.get(pedido.id)
    if repetida is not None:
        guardado = (
            repetida.autor_id, repetida.decisao, repetida.origem, repetida.motivo,
            repetida.retifica_avaliacao_id,
        )
        if guardado != (usuario, pedido.decisao, pedido.origem, motivo, corrige):
            raise _conflito(MESMO_ID_OUTRO_CONTEUDO)
        return projetar_decisao(repetida)

    vigente = decisao_vigente(decisoes)
    escrita = avaliar_escrita(pessoa, ator, vigente)
    if escrita["estado"] == "fechada":
        raise HTTPException(*RECUSA_FECHADA[escrita["motivo"]])
    if antes != (vigente.id if vigente else None):
        raise _conflito(CHEGOU_OUTRA_DECISAO)
    if corrige is not None and corrige not in por_id:
        # Mesmo texto para inexistente, de outra pessoa ou de outra igreja.
        raise HTTPException(status.HTTP_404_NOT_FOUND, DECISAO_NAO_ENCONTRADA)
    if opcao_pedida(pedido.decisao, pedido.origem, corrige, vigente) not in escrita["opcoes"]:
        raise _invalido(
            APTO_SEM_EVIDENCIA if pedido.origem == "avaliacao" else SEM_LEGADO_VIGENTE
        )

    gravada = db.execute(_SQL_GRAVAR, {
        "id": pedido.id, "t": tenant, "p": pessoa_id, "u": usuario,
        "decisao": pedido.decisao, "origem": pedido.origem, "motivo": motivo,
        "retifica": corrige,
    }).mappings().first()
    if gravada is None:  # identificador já usado em outra pessoa ou igreja
        raise _conflito(MESMO_ID_OUTRO_CONTEUDO)
    return projetar_decisao(DecisaoRegistrada(
        id=pedido.id, decisao=pedido.decisao, origem=pedido.origem, motivo=motivo,
        autor_id=usuario, autor_nome=central["autor_nome"],
        retifica_avaliacao_id=corrige, **gravada,
    ))
