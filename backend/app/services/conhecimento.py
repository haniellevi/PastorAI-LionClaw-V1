"""Autorização de conhecimento oficial, compartilhada por futuros callers.

Visitante recebe igreja resolvida pelo servidor; nunca aceitar tenant do modelo.
Públicos pertencem ao snapshot, não a claims/cache.
"""
from dataclasses import dataclass
from uuid import UUID
from sqlalchemy.exc import DBAPIError
from app.datas import hoje_da_igreja

from fastapi import HTTPException
from sqlalchemy import text

from app.deps import CurrentUser
from app.domain.conhecimento import PUBLICADORES, PUBLICO_VISITANTE, REVISORES, TIPOS_PESSOA_MEMBRO


@dataclass(frozen=True)
class Visitante:
    igreja_id: UUID


def rows(db, sql, **params):
    return [dict(r) for r in db.execute(text(sql), params).mappings()]


def sqlstate(exc):
    return getattr(exc.orig, 'sqlstate', None) or getattr(exc.orig, 'pgcode', None)


def actor(db, user, travar=True):
    """Revalida acesso e papéis; claims do CurrentUser não concedem privilégios.

    Gravação trava as linhas conferidas; leitura (``travar=False``) só consulta.
    """
    t, uid = UUID(user.igreja_id), UUID(user.app_user_id)
    trava = 'for share' if travar else ''
    found = rows(db, f"""select u.id from app_users u
        where u.igreja_id=:t and u.id=:u and u.status='ativo' {trava}""", t=t,u=uid)
    if not found:
        raise HTTPException(403, 'Acesso indisponível')
    roles = {r['papel'] for r in rows(db, f'''select papel from user_roles
        where igreja_id=:t and user_id=:u {trava}''', t=t,u=uid)}
    return t, uid, roles


def editor_autorizado(db, t, uid, roles, travar=True):
    if roles & PUBLICADORES:
        return True
    if 'pastor' not in roles or uid is None:
        return False
    # Conditional on R4: its annulment column must exist. A missing table or
    # column never falls back to R1's broader definition of vigentes_em.
    try:
        with db.begin_nested():
            assignments = rows(db, f"""select pessoa_id from responsabilidades_setor
                where igreja_id=:t and setor='conhecimento_oficial'
                and anulada_em is null and inicio<=:em and (fim is null or fim>:em)
                {'for share' if travar else ''}""", t=t, em=hoje_da_igreja())
            if len(assignments) != 1:
                return False
            links = rows(db, f"""select u.id,u.status from app_users u join pessoas p
                on p.igreja_id=u.igreja_id and p.id=u.pessoa_id
                where u.igreja_id=:t and p.id=:p and p.arquivada_em is null
                {'for share of u,p' if travar else ''}""", t=t, p=assignments[0]['pessoa_id'])
            return len(links) == 1 and links[0]['id'] == uid and links[0]['status'] == 'ativo'
    except DBAPIError as exc:
        if sqlstate(exc) in {'42P01', '42703'}:
            return False
        raise


# Shared predicate for individual reads, batch revalidation and editorial pages.
# Only metadata aliases v/d are used; content is never hydrated here.
# Administrador: tudo. Pastor responsável: em revisão, vigente e o que ele escreveu.
# Os demais: só a vigente cujo público os inclui.
LEITURA_SQL = """(
    :admin
    or (:revisor and (v.estado='em_revisao' or v.autor_id=:uid))
    or (v.estado='publicada' and d.vigente_id=v.id
        and (:revisor or v.publicos && cast(:audiences as text[])))
)"""


def contexto_leitura(db, usuario: CurrentUser | Visitante):
    t = UUID(str(usuario.igreja_id))
    uid, roles = None, set()
    audiences = [PUBLICO_VISITANTE]
    if not isinstance(usuario, Visitante):
        t, uid, roles = actor(db, usuario, travar=False)
        audiences.extend('papel:' + role for role in roles)
        if rows(db, """select p.id from app_users u join pessoas p
            on p.igreja_id=u.igreja_id and p.id=u.pessoa_id
            where u.igreja_id=:t and u.id=:u and p.tipo::text=any(:tipos)
            and p.arquivada_em is null and p.sem_interesse is false""",
            t=t, u=uid, tipos=list(TIPOS_PESSOA_MEMBRO)):
            audiences.append('membros')
    return dict(t=t, uid=uid, admin=bool(roles & PUBLICADORES),
                revisor=editor_autorizado(db, t, uid, roles, travar=False), audiences=audiences)


def versoes_legiveis(db, usuario: CurrentUser | Visitante, versoes, context=None):
    """Uma autorização em lote; ``context`` reaproveita a já conferida no mesmo pedido."""
    ids = [UUID(str(v)) for v in versoes]
    if not ids:
        return set()
    try:
        context = context or contexto_leitura(db, usuario)
    except HTTPException as exc:
        if exc.status_code != 403:
            raise
        return set()
    found = rows(db, f"""select v.id from conhecimento_versoes v
        join conhecimento_documentos d on d.igreja_id=v.igreja_id and d.id=v.documento_id
        where v.igreja_id=:t and v.id=any(cast(:ids as uuid[])) and {LEITURA_SQL}""",
        **context, ids=ids)
    return {v['id'] for v in found}


def pode_ler(db, usuario: CurrentUser | Visitante, versao: UUID) -> bool:
    """Negação padrão; a mesma política serve à leitura individual e em lote."""
    return UUID(str(versao)) in versoes_legiveis(db, usuario, [versao])
