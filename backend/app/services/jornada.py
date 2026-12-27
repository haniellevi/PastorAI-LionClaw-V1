"""Administração da árvore ministerial e das etapas avançadas."""

from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError

from app.db.models import Pessoa
from app.services.enviar_detalhe import central_ativa

PAPEIS = {"admin", "pastor"}


def autorizar(db, user, *, escrita=False):
    if not user.roles & PAPEIS:
        raise HTTPException(403, "Acesso à Jornada indisponível")
    tenant = UUID(user.igreja_id)
    try:
        central_ativa(db, tenant, UUID(user.app_user_id), travar=escrita)
    except DBAPIError as exc:
        code = getattr(exc.orig, "sqlstate", None) or getattr(exc.orig, "pgcode", None)
        if not escrita or code != "55P03":
            raise
        db.rollback()
        raise HTTPException(
            409, "A autorização da Jornada está sendo atualizada. Tente novamente."
        ) from None
    return tenant


def pessoas(db, user, q, *, lideres):
    tenant = autorizar(db, user)
    consulta = select(Pessoa.id, Pessoa.nome, Pessoa.etapa, Pessoa.lider_id).where(
        Pessoa.igreja_id == tenant,
        Pessoa.arquivada_em.is_(None),
        Pessoa.sem_interesse.is_(False),
    )
    if lideres:
        consulta = consulta.where(Pessoa.apto_lider.is_(True))
    if q.strip():
        consulta = consulta.where(Pessoa.nome.icontains(q.strip(), autoescape=True))
    return db.execute(consulta.order_by(Pessoa.nome, Pessoa.id).limit(50)).mappings().all()


def validar_caminho(vinculos, pessoa_id, lider_id):
    visitados = {pessoa_id}
    while lider_id is not None:
        if lider_id in visitados:
            raise HTTPException(409, "Esse vínculo criaria ou manteria um ciclo de liderança")
        visitados.add(lider_id)
        lider_id = vinculos.get(lider_id)


def definir_lider(db, user, pessoa_id, lider_id):
    tenant = autorizar(db, user, escrita=True)
    # A leitura do grafo vem em outra instrução, após obter o lock do tenant.
    # Em snapshots repetíveis essa leitura poderia enxergar um grafo anterior.
    bloqueado = db.execute(text("""
        select case when current_setting('transaction_isolation') = 'read committed'
        then pg_try_advisory_xact_lock(hashtextextended(:chave, 0)) else false end
    """), {"chave": f"jornada-lider:{tenant}"}).scalar_one()
    if not bloqueado:
        raise HTTPException(409, "A liderança está sendo atualizada. Tente novamente.")

    pessoas = db.execute(select(Pessoa).where(
        Pessoa.igreja_id == tenant,
        Pessoa.id.in_([pessoa_id, lider_id]),
        Pessoa.arquivada_em.is_(None),
        Pessoa.sem_interesse.is_(False),
    ).order_by(Pessoa.id).with_for_update().execution_options(
        populate_existing=True,
    )).scalars().all()
    por_id = {pessoa.id: pessoa for pessoa in pessoas}
    if pessoa_id not in por_id or lider_id not in por_id:
        raise HTTPException(404, "Pessoa ou líder não encontrado")
    if not por_id[lider_id].apto_lider:
        raise HTTPException(409, "O líder precisa ter o Reencontro marcado")

    # Incluir arquivados no grafo evita um ciclo latente após reativação.
    vinculos = dict(db.execute(select(Pessoa.id, Pessoa.lider_id).where(
        Pessoa.igreja_id == tenant,
    )).all())
    validar_caminho(vinculos, pessoa_id, lider_id)
    por_id[pessoa_id].lider_id = lider_id
    db.commit()
    return {"pessoaId": pessoa_id, "liderId": lider_id}
