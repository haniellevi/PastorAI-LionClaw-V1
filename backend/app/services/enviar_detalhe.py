"""Leitura do detalhe de Enviar (CAP58c E4), contrato ``enviar-detalhe-v1``.

``carregar_detalhe`` é só leitura: sem escrita, sem trava de linha
(``for update``/``for share``), sem instantâneo e sem commit. A projeção é a de
``app.domain.enviar_detalhe``; este módulo busca os dados no tenant autenticado e
os entrega a ela.

- A Central ativa é revalidada no banco a cada chamada [C4], além do
  ``require_central`` da rota: usuário ``ativo`` com papel admin ou pastor.
- Toda consulta filtra ``igreja_id`` do contexto autenticado (defesa em
  profundidade sobre a RLS); pessoa de outra igreja ou inexistente é o mesmo 404.
- ``autor.nome`` vem da pessoa vinculada ao autor na mesma igreja; sem pessoa
  vinculada, é o nome da conta. Fica ``None`` se não puder ser resolvido.
- Uma consulta de decisões que falhou (por exemplo, tabela ainda ausente no
  ambiente) ou um registro incompatível com o contrato vira 503, nunca lista
  vazia. Nenhum ``motivo`` é registrado em log nem vai para a mensagem de erro.
- ``escrita`` sai dos mesmos dados e da mesma regra que o registro cumpre: o POST
  (``app.services.enviar_decisoes``) repete estas consultas, com ``travar=True``.
"""
from __future__ import annotations

from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import text
from sqlalchemy.engine import RowMapping
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.deps import CurrentUser
from app.domain.enviar_detalhe import (
    AtorDetalhe,
    DecisaoRegistrada,
    PessoaDetalhe,
    montar_detalhe,
)

ACESSO_INDISPONIVEL = "Acesso à coordenação indisponível"
PESSOA_NAO_ENCONTRADA = "Pessoa não encontrada"
DETALHE_INDISPONIVEL = "Decisões pastorais indisponíveis no momento"

_CENTRAL_ATIVA = """select u.pessoa_id, ap.nome as autor_nome
    from app_users u
    join user_roles r on r.igreja_id = u.igreja_id and r.user_id = u.id
    left join pessoas ap on ap.igreja_id = u.igreja_id and ap.id = u.pessoa_id
    where u.igreja_id = {igreja} and u.id = :u and u.status = 'ativo'
    and r.papel in ('admin', 'pastor') limit 1"""
_SQL_CENTRAL_ATIVA = text(_CENTRAL_ATIVA.format(igreja=":t"))
# A igreja é travada antes da conta e do papel, na ordem em que a exclusão de uma
# igreja trava: quem chega depois espera aqui, sem segurar nada, e não no meio da
# gravação. Com a igreja presa, esperar por outra tela é perigoso: toda gravação em
# ``pessoas`` precisa da igreja (gatilho de cobrança), as duas se cruzam e, depois de
# 1 s, o PostgreSQL derruba uma delas. Por isso a conta não espera (aprovar uma
# multiplicação de célula segura a do novo líder) e a ficha, abaixo, espera pouco.
_SQL_CENTRAL_ATIVA_TRAVADA = text(
    _CENTRAL_ATIVA.format(igreja="(select i.id from igrejas i where i.id = :t for key share)")
    + " for share of u, r nowait"
)

# Solicitação de célula ainda aberta, feita por quem consulta, sobre esta pessoa.
_PESSOA = """select p.id, p.nome, p.arquivada_em is not null as arquivada,
    p.sem_interesse as csim, p.apto_lider,
    exists (select 1 from celula_solicitacao s
        where s.igreja_id = p.igreja_id and s.solicitante_id = :ator
        and s.status in ('aguardando', 'ajuste_solicitado')
        and (s.pessoa_id = p.id
            or s.payload_proposto->>'novo_lider_id' = cast(p.id as text))
    ) as autor_de_solicitacao
    from pessoas p where p.igreja_id = :t and p.id = :p"""
_SQL_PESSOA = text(_PESSOA)
# Menos que o 1 s do PostgreSQL: quem desiste é o registro, e a outra tela conclui.
_SQL_PESSOA_TRAVADA = text("set local lock_timeout = '300ms'; " + _PESSOA + " for update of p")

_SQL_DECISOES = text(
    """select a.id, a.ordem, a.decisao, a.origem, a.motivo, a.autor_id,
    coalesce(ap.nome, u.nome) as autor_nome, a.criada_em, a.versao_regras,
    a.retifica_avaliacao_id
    from enviar_avaliacoes a
    left join app_users u on u.igreja_id = a.igreja_id and u.id = a.autor_id
    left join pessoas ap on ap.igreja_id = u.igreja_id and ap.id = u.pessoa_id
    where a.igreja_id = :t and a.pessoa_id = :p
    order by a.ordem desc"""
)


def central_ativa(
    db: Session, tenant: UUID, usuario: UUID, *, travar: bool = False
) -> RowMapping:
    """``pessoa_id`` e nome de quem pede, só se ainda for da Central [C4]."""
    consulta = _SQL_CENTRAL_ATIVA_TRAVADA if travar else _SQL_CENTRAL_ATIVA
    linha = db.execute(consulta, {"t": tenant, "u": usuario}).mappings().first()
    if linha is None:
        raise HTTPException(status.HTTP_403_FORBIDDEN, ACESSO_INDISPONIVEL)
    return linha


def pessoa_e_ator(
    db: Session, tenant: UUID, pessoa_id: UUID, ator_id: UUID | None, *, travar: bool = False
) -> tuple[PessoaDetalhe, AtorDetalhe]:
    """A pessoa do tenant e a relação de quem pede com ela."""
    consulta = _SQL_PESSOA_TRAVADA if travar else _SQL_PESSOA
    linha = db.execute(
        consulta, {"t": tenant, "p": pessoa_id, "ator": ator_id}
    ).mappings().first()
    if linha is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, PESSOA_NAO_ENCONTRADA)
    return (
        PessoaDetalhe(
            id=linha["id"],
            nome=linha["nome"],
            arquivada=linha["arquivada"],
            csim=linha["csim"],
            apto_lider=linha["apto_lider"],
        ),
        AtorDetalhe(pessoa_id=ator_id, autor_de_solicitacao=linha["autor_de_solicitacao"]),
    )


def decisoes_da_pessoa(db: Session, tenant: UUID, pessoa_id: UUID) -> list[DecisaoRegistrada]:
    registros = db.execute(_SQL_DECISOES, {"t": tenant, "p": pessoa_id}).mappings().all()
    return [DecisaoRegistrada(**registro) for registro in registros]


def carregar_detalhe(db: Session, user: CurrentUser, pessoa_id: UUID) -> dict:
    """Detalhe v1 de uma pessoa do tenant autenticado, estritamente de leitura."""
    tenant, usuario = UUID(user.igreja_id), UUID(user.app_user_id)
    central = central_ativa(db, tenant, usuario)
    pessoa, ator = pessoa_e_ator(db, tenant, pessoa_id, central["pessoa_id"])
    try:
        return montar_detalhe(pessoa, decisoes_da_pessoa(db, tenant, pessoa_id), ator)
    except (SQLAlchemyError, ValueError, TypeError):
        # Sem encadear a exceção original: ela pode carregar parâmetros ou linhas.
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, DETALHE_INDISPONIVEL
        ) from None
