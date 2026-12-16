"""Leitura do detalhe de Enviar (CAP58c E4), contrato ``enviar-detalhe-v1``.

Somente leitura: sem escrita, sem trava de linha (``for update``/``for share``),
sem instantâneo e sem commit. A projeção é a de ``app.domain.enviar_detalhe``;
este módulo só busca os dados no tenant autenticado e os entrega a ela.

- A Central ativa é revalidada no banco a cada chamada [C4], além do
  ``require_central`` da rota: usuário ``ativo`` com papel admin ou pastor.
- Toda consulta filtra ``igreja_id`` do contexto autenticado (defesa em
  profundidade sobre a RLS); pessoa de outra igreja ou inexistente é o mesmo 404.
- ``autor.nome`` vem da pessoa vinculada ao autor na mesma igreja; fica ``None``
  se não puder ser resolvido.
- Uma consulta de decisões que falhou (por exemplo, tabela ainda ausente no
  ambiente) ou um registro incompatível com o contrato vira 503, nunca lista
  vazia. Nenhum ``motivo`` é registrado em log nem vai para a mensagem de erro.
- ``escrita`` continua fechada: a capacidade de registro (E5) não existe aqui.
"""
from __future__ import annotations

from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.deps import CurrentUser
from app.domain.enviar_detalhe import DecisaoRegistrada, PessoaDetalhe, montar_detalhe

ACESSO_INDISPONIVEL = "Acesso à coordenação indisponível"
PESSOA_NAO_ENCONTRADA = "Pessoa não encontrada"
DETALHE_INDISPONIVEL = "Decisões pastorais indisponíveis no momento"

_SQL_CENTRAL_ATIVA = text(
    """select 1 from app_users u join user_roles r
    on r.igreja_id = u.igreja_id and r.user_id = u.id
    where u.igreja_id = :t and u.id = :u and u.status = 'ativo'
    and r.papel in ('admin', 'pastor') limit 1"""
)

_SQL_PESSOA = text(
    """select p.id, p.nome, p.arquivada_em is not null as arquivada,
    p.sem_interesse as csim, p.apto_lider
    from pessoas p where p.igreja_id = :t and p.id = :p"""
)

_SQL_DECISOES = text(
    """select a.id, a.ordem, a.decisao, a.origem, a.motivo, a.autor_id,
    ap.nome as autor_nome, a.criada_em, a.versao_regras, a.retifica_avaliacao_id
    from enviar_avaliacoes a
    left join app_users u on u.igreja_id = a.igreja_id and u.id = a.autor_id
    left join pessoas ap on ap.igreja_id = u.igreja_id and ap.id = u.pessoa_id
    where a.igreja_id = :t and a.pessoa_id = :p
    order by a.ordem desc"""
)


def _revalidar_central(db: Session, tenant: UUID, usuario: UUID) -> None:
    ativa = db.execute(_SQL_CENTRAL_ATIVA, {"t": tenant, "u": usuario}).first()
    if ativa is None:
        raise HTTPException(status.HTTP_403_FORBIDDEN, ACESSO_INDISPONIVEL)


def carregar_detalhe(db: Session, user: CurrentUser, pessoa_id: UUID) -> dict:
    """Detalhe v1 de uma pessoa do tenant autenticado, estritamente de leitura."""
    tenant, usuario = UUID(user.igreja_id), UUID(user.app_user_id)
    _revalidar_central(db, tenant, usuario)

    linha = db.execute(_SQL_PESSOA, {"t": tenant, "p": pessoa_id}).mappings().first()
    if linha is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, PESSOA_NAO_ENCONTRADA)

    try:
        registros = db.execute(_SQL_DECISOES, {"t": tenant, "p": pessoa_id}).mappings().all()
        return montar_detalhe(
            PessoaDetalhe(
                id=linha["id"],
                nome=linha["nome"],
                arquivada=linha["arquivada"],
                csim=linha["csim"],
                apto_lider=linha["apto_lider"],
            ),
            [DecisaoRegistrada(**registro) for registro in registros],
        )
    except (SQLAlchemyError, ValueError, TypeError):
        # Sem encadear a exceção original: ela pode carregar parâmetros ou linhas.
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, DETALHE_INDISPONIVEL
        ) from None
