"""Coleções da Central. Nenhuma projeção inclui motivos ou autores."""

from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.deps import CurrentUser
from app.services.enviar_detalhe import DETALHE_INDISPONIVEL, central_ativa

_PESSOAS = """
    select p.id, p.nome, a.id as avaliacao_id, a.decisao, a.criada_em, a.versao_regras,
        a.origem, (p.apto_lider and coalesce(a.decisao <> 'nao_apto', true)) as apto_lider
    from pessoas p
    left join enviar_avaliacoes a on a.igreja_id = p.igreja_id and a.pessoa_id = p.id
        and a.ordem = (select max(v.ordem) from enviar_avaliacoes v
                       where v.igreja_id = p.igreja_id and v.pessoa_id = p.id)
    where p.igreja_id = :t and p.arquivada_em is null and p.sem_interesse is not true
      and lower(p.nome) like lower(:q) escape '!'
"""

_HISTORICO = """
    select s.id, s.tipo, s.status, s.created_at as criada_em, s.decidido_em, s.celula_id
    from celula_solicitacao s
    join celulas c on c.igreja_id = s.igreja_id and c.id = s.celula_id
    where s.igreja_id = :t and s.tipo = 'multiplicacao'
        and (lower(c.nome) like lower(:q) escape '!'
             or 'multiplicação' like lower(:q) escape '!'
             or s.tipo like lower(:q) escape '!')
"""


def _pagina(consulta: str, ordem: str, filtro: str = ""):
    # A contagem e a página compartilham o mesmo snapshot, inclusive fora do total.
    return text(f"""
        with filtrado as ({consulta}), elegivel as (select * from filtrado {filtro}),
        pagina as (select * from elegivel order by {ordem} limit :limite offset :inicio)
        select pagina.*, contagem.total
        from (select count(*) as total from elegivel) contagem
        left join pagina on true order by {ordem}
    """)


_PAGINA_PESSOAS = _pagina(
    _PESSOAS, "nome, id",
    "where :grupo = 'todos' or apto_lider = (:grupo = 'aptos')",
)
_PAGINA_HISTORICO = _pagina(_HISTORICO, "criada_em desc, id desc")


def carregar(
    db: Session, user: CurrentUser, *, q: str, page: int, page_size: int,
    grupo: str | None = None,
) -> dict:
    tenant, usuario = UUID(user.igreja_id), UUID(user.app_user_id)
    busca = q.strip().replace("!", "!!").replace("%", "!%").replace("_", "!_")
    consulta = _PAGINA_PESSOAS if grupo is not None else _PAGINA_HISTORICO
    try:
        central_ativa(db, tenant, usuario)
        linhas = db.execute(
            consulta,
            {"t": tenant, "q": f"%{busca}%", "grupo": grupo,
             "limite": page_size, "inicio": (page - 1) * page_size},
        ).mappings().all()
    except SQLAlchemyError:
        raise HTTPException(503, DETALHE_INDISPONIVEL) from None

    items = []
    for linha in linhas:
        item = dict(linha)
        item.pop("total")
        if item["id"] is None:
            continue
        if grupo is not None:
            avaliacao_id = item.pop("avaliacao_id")
            ultima = {campo: item.pop(campo) for campo in ("decisao", "criada_em", "versao_regras")}
            apto = item["apto_lider"] = bool(item["apto_lider"])
            item.update(
                situacao="apto_para_avaliacao" if apto else "pendente",
                origem=(item["origem"] or "legado") if apto else None,
                pendencias=[],
                ultima_avaliacao={"id": avaliacao_id, **ultima} if avaliacao_id else None,
            )
        items.append(item)
    return {"items": items, "total": linhas[0]["total"], "page": page, "page_size": page_size}
