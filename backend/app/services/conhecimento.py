"""Autorização de conhecimento oficial, compartilhada por futuros callers.

Visitante recebe igreja resolvida pelo servidor; nunca aceitar tenant do modelo.
Públicos pertencem ao snapshot, não a claims/cache.
"""
from dataclasses import dataclass
import re
import unicodedata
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


_ACENTOS = '[\u0300-\u036f]'
_SEM_ACENTO = "regexp_replace(normalize({},nfkd),:acentos,'','g')"
_VAZIAS = frozenset(
    'a ao aos as com como da das de do dos e em eu na nas no nos o onde os para '
    'pela pelo por qual quais quando que quem sao se tem um uma'.split()
)
_PLURAL = re.compile(r'(?<=\w{4})(?:oes|ao|ns|m|es|s)$')
MAX_CONSULTA_CARACTERES = 200
MAX_TERMOS_CONSULTA = 12
MAX_RESULTADOS_CONSULTA = 20

# Predicado exclusivo de consulta publicada: exige versão publicada e vigente
# da mesma igreja, filtrada pela audiência autorizada na mesma instrução SQL.
LEITURA_PUBLICADA_SQL = (
    "v.igreja_id=:t and v.estado='publicada' and d.vigente_id=v.id and ("
    ":admin or :revisor or v.publicos && cast(:audiences as text[])"
    ")"
)


# A ficha habilita membros. Papéis exigem ainda um único vínculo de conta elegível.
_CTES_CANAL_SQL = """pessoa_elegivel as (
    select p.id,p.igreja_id,p.tipo from pessoas p
    where p.igreja_id=:t and p.id=:p
      and p.arquivada_em is null and p.sem_interesse is false
), contas_elegiveis as (
    select u.id,u.igreja_id,count(*) over () as total
    from app_users u join pessoa_elegivel p
    on u.igreja_id=p.igreja_id and u.pessoa_id=p.id
    where u.status='ativo' and u.clerk_user_id is not null
), """

_LEITURA_CANAL_SQL = """v.igreja_id=:t and v.estado='publicada' and d.vigente_id=v.id and (
    v.publicos && cast(:audiences as text[])
    or (
        'membros'=any(v.publicos) and exists (
            select 1 from pessoa_elegivel where tipo::text=any(cast(:tipos as text[]))
        )
    )
    or exists (
        select 1 from contas_elegiveis u join user_roles r
        on r.igreja_id=u.igreja_id and r.user_id=u.id
        where u.total=1 and concat('papel:',r.papel)=any(v.publicos)
    )
)"""


@dataclass(frozen=True)
class InterlocutorCanal:
    """Interlocutor de canal externo (ex.: WhatsApp) resolvido pelo servidor.

    Por padrão (``identidade_confirmada=False``), concede apenas o acesso mínimo
    (``institucional_publico``), mesmo quando ``pessoa_id`` está presente.
    Nunca construir com ``igreja_id`` ou privilégios informados pelo modelo.
    """

    igreja_id: UUID
    pessoa_id: UUID | None = None
    identidade_confirmada: bool = False


def _contexto_minimo(igreja_id: UUID) -> dict:
    return dict(
        t=igreja_id,
        uid=None,
        admin=False,
        revisor=False,
        audiences=[PUBLICO_VISITANTE],
    )


def contexto_consulta_publicada(
    db, usuario: CurrentUser | Visitante | InterlocutorCanal
) -> dict:
    """Resolve o contexto base. Restrições do canal são avaliadas no SQL."""
    if isinstance(usuario, (Visitante, InterlocutorCanal)):
        return _contexto_minimo(UUID(str(usuario.igreja_id)))
    return contexto_leitura(db, usuario)


def termos_consulta_publicada(consulta: str) -> list[str]:
    """Extrai termos normalizados e limitados para consulta em documentos publicados."""
    if not isinstance(consulta, str):
        return []
    recorte = consulta.replace('\x00', ' ')[:MAX_CONSULTA_CARACTERES]
    simples = re.sub(_ACENTOS, '', unicodedata.normalize('NFKD', recorte)).lower()
    palavras = re.findall(r'\w+', simples)
    if not palavras:
        return []
    uteis = [p for p in palavras if p not in _VAZIAS] or palavras
    termos = [_PLURAL.sub('', p) for p in dict.fromkeys(uteis)]
    return list(dict.fromkeys(t for t in termos if t))[:MAX_TERMOS_CONSULTA]


def _trecho_publicado(achado: dict, termos: list[str]) -> dict:
    """Recorta o trecho ao redor do primeiro termo achado, sem metadados editoriais."""
    texto = unicodedata.normalize('NFC', achado['conteudo'])
    simples = ''.join(unicodedata.normalize('NFKD', letra)[0] for letra in texto)
    palavra = re.search(rf"\b(?:{'|'.join(termos)})", simples, re.IGNORECASE)
    onde = palavra.start() if palavra else 0
    antes, depois = texto[:onde], texto[onde:]
    ordem = max(1, sum(bool(linha.strip()) for linha in texto[:onde + 1].splitlines()))
    if len(antes) > 100:
        antes = '…' + re.sub(r'^\S*\s', '', antes[-100:])
    if len(depois) > 200:
        depois = re.sub(r'\s\S*$', '', depois[:200]) + '…'
    return dict(
        titulo=achado['titulo'],
        versao_id=achado['id'],
        secao=f'Parágrafo {ordem}',
        trecho=' '.join((antes + depois).split()),
        ordem=ordem,
    )


def consultar_publicado(
    db,
    usuario: CurrentUser | Visitante | InterlocutorCanal,
    consulta: str,
    *,
    limite: int = MAX_RESULTADOS_CONSULTA,
) -> list[dict]:
    """Consulta somente versões publicadas e vigentes autorizadas ao interlocutor.

    - Autoriza e lê na mesma instrução SQL (sem janela entre checagem e leitura).
    - Nunca retorna rascunho, versão em revisão, substituída, revogada ou anterior.
    - Entrada sem palavras úteis retorna lista vazia (sem ``HTTPException`` 422),
      permitindo ao caller decidir o encaminhamento com segurança.
    """
    if isinstance(limite, bool) or not isinstance(limite, int) or limite < 1:
        raise ValueError('limite deve ser inteiro positivo')
    limite_efetivo = min(limite, MAX_RESULTADOS_CONSULTA)
    context = contexto_consulta_publicada(db, usuario)
    termos = termos_consulta_publicada(consulta)
    if not termos:
        return []
    ctes = ''
    leitura = LEITURA_PUBLICADA_SQL
    if (
        isinstance(usuario, InterlocutorCanal)
        and usuario.identidade_confirmada is True
        and usuario.pessoa_id is not None
    ):
        ctes = _CTES_CANAL_SQL
        leitura = _LEITURA_CANAL_SQL
        context.update(p=UUID(str(usuario.pessoa_id)), tipos=sorted(TIPOS_PESSOA_MEMBRO))
    achados = rows(
        db,
        f"""with {ctes}autorizadas as materialized (
        select v.id,v.conteudo,v.publicada_em,d.titulo,d.assunto
        from conhecimento_versoes v join conhecimento_documentos d
        on d.igreja_id=v.igreja_id and d.id=v.documento_id
        where {leitura})
        select id,titulo,conteudo from autorizadas
        where {_SEM_ACENTO.format("concat_ws(' ',titulo,assunto,conteudo)")} ~* all(cast(:termos as text[]))
        order by {_SEM_ACENTO.format('titulo')} ~* all(cast(:termos as text[])) desc,publicada_em desc,id
        limit :limite""",
        **context,
        acentos=_ACENTOS,
        termos=[rf'\m{termo}' for termo in termos],
        limite=limite_efetivo,
    )
    return [_trecho_publicado(achado, termos) for achado in achados]


def consultar_publico_do_robo(db, igreja_id: UUID, consulta: str) -> list[dict]:
    """O robô consulta somente o público institucional, inclusive para membros."""
    return consultar_publicado(db, Visitante(igreja_id), consulta)
