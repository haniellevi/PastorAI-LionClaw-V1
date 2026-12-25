"""Ciclo editorial transacional; caller confirma commit antes de responder.

Edição sempre cria snapshot, inclusive de rascunho. Locks por operação e documento
serializam retries, edição, publicação e revogação. Não executa texto nem URLs.
"""
import hashlib
import json
import re
import unicodedata
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError, IntegrityError

from app.domain.conhecimento import PUBLICADORES, REVISORES
from app.services.conhecimento import (actor, rows, contexto_leitura, sqlstate,
                                       versoes_legiveis, LEITURA_SQL, editor_autorizado)


# Busca: o mesmo desmonte tira o acento do documento (no banco) e da consulta (aqui).
ACENTOS='[\u0300-\u036f]'
SEM_ACENTO="regexp_replace(normalize({},nfkd),:acentos,'','g')"
VAZIAS=frozenset('a ao aos as com como da das de do dos e em eu na nas no nos o onde os para '
                 'pela pelo por qual quais quando que quem sao se tem um uma'.split())
# "reuniões" acha "reunião", "jovem" acha "jovens": compara sem o fim que muda no plural.
PLURAL=re.compile(r'(?<=\w{4})(?:oes|ao|ns|m|es|s)$')
MAX_RESULTADOS=20


def require(roles,allowed):
    if not roles & allowed:
        raise HTTPException(403,'Sem permissão editorial')


def document(db,t,did):
    found=rows(db,'''select * from conhecimento_documentos
        where igreja_id=:t and id=:d for update''',t=t,d=did)
    if not found:
        raise HTTPException(404,'Documento não encontrado')
    return found[0]


def version(db,t,did,vid):
    found=rows(db,'''select * from conhecimento_versoes
        where igreja_id=:t and documento_id=:d and id=:v for update''',t=t,d=did,v=vid)
    if not found:
        raise HTTPException(404,'Versão não encontrada')
    return found[0]


def ack(operation):
    return dict(operacao_id=operation['id'],documento_id=operation['documento_id'],
                versao_id=operation['versao_id'],acao=operation['tipo'])


def executar(db,user,kind,did,payload):
    """Uma operação atômica, com recibo sem conteúdo e sem commit interno."""
    try:
        return _executar(db,user,kind,did,payload)
    except DBAPIError as exc:
        if sqlstate(exc)!='40P01':
            raise
        # Choque de travas: o banco desfez esta operação inteira; repetir resolve.
        raise HTTPException(409,'Outra alteração estava em andamento. Tente de novo.') from exc


def _executar(db,user,kind,did,payload):
    t,uid,roles=actor(db,user)
    require(roles,PUBLICADORES if kind in {'publicar','revogar'} else REVISORES)
    if not editor_autorizado(db, t, uid, roles):
        raise HTTPException(403, "Sem responsabilidade editorial vigente")
    # O banco não guarda caractere nulo. ``detail`` em texto é o que a tela mostra.
    if any('\x00' in getattr(payload,field,'') for field in ('titulo','assunto','origem','conteudo')):
        raise HTTPException(422,'O texto tem um caractere invisível que não pode ser salvo. '
                            'Cole de novo sem formatação.')
    did=UUID(str(did))
    fingerprint=hashlib.sha256(json.dumps(
        dict(acao=kind,documento_id=str(did),payload=payload.model_dump(mode='json')),
        sort_keys=True,separators=(',',':')).encode()).hexdigest()
    # Stable integer in PG, scoped by tenant; no document text in locks/logs.
    db.execute(text('select pg_advisory_xact_lock(hashtextextended(:key,0))'),
               dict(key=f'conhecimento:{t}:{payload.operacao_id}'))
    db.execute(text('select pg_advisory_xact_lock(hashtextextended(:key,0))'),
               dict(key=f'conhecimento-documento:{t}:{did}'))
    prior=rows(db,'''select * from conhecimento_operacoes
        where igreja_id=:t and id=:id''',t=t,id=payload.operacao_id)
    if prior:
        receipt=prior[0]
        if (receipt['ator_id'],receipt['fingerprint'])!=(uid,fingerprint):
            raise HTTPException(409,'Operação reutilizada com outros dados')
        return ack(receipt)
    try:
        with db.begin_nested():
            if kind=='criar':
                if not roles & PUBLICADORES and payload.responsavel_id!=uid:
                    raise HTTPException(403,'Proposta fora da sua área')
                responsible=rows(db,'''select u.id from app_users u join user_roles r
                    on r.igreja_id=u.igreja_id and r.user_id=u.id
                    where u.igreja_id=:t and u.id=:u and u.status='ativo'
                    and r.papel::text=any(:roles) for share of u,r''',
                    t=t,u=payload.responsavel_id,roles=sorted(REVISORES))
                if not responsible:
                    raise HTTPException(422,'Responsável editorial indisponível')
                db.execute(text('''insert into conhecimento_documentos
                    (id,igreja_id,titulo,assunto,responsavel_id,autor_id)
                    values(:d,:t,:title,:subject,:r,:u)'''),dict(d=did,t=t,
                    title=payload.titulo,subject=payload.assunto,r=payload.responsavel_id,u=uid))
                doc=document(db,t,did)
                insert_snapshot(db,t,uid,did,payload,None)
            else:
                doc=document(db,t,did)
                if kind=='editar':
                    expected=doc['rascunho_id'] or doc['vigente_id']
                    if expected is not None and expected!=payload.anterior_id:
                        raise HTTPException(409,'A versão mudou; atualize o documento')
                    old=version(db,t,did,payload.anterior_id)
                    if not roles & PUBLICADORES and not versoes_legiveis(db,user,[old['id']],
                            dict(t=t,uid=uid,admin=False,revisor=True,audiences=[])):
                        raise HTTPException(403,'Você não tem acesso ao texto desta versão')
                    if expected is not None and old['estado'] not in {'rascunho','em_revisao','publicada'}:
                        raise HTTPException(409,'Versão indisponível para edição')
                    insert_snapshot(db,t,uid,did,payload,payload.anterior_id)
                    if old['estado'] in {'rascunho','em_revisao'}:
                        db.execute(text("""update conhecimento_versoes set estado='substituida'
                            where igreja_id=:t and id=:v"""),dict(t=t,v=old['id']))
                else:
                    current=version(db,t,did,payload.versao_id)
                    apply_action(db,t,uid,roles,kind,doc,current,payload)
            receipt=dict(t=t,id=payload.operacao_id,d=did,v=payload.versao_id,u=uid,k=kind,h=fingerprint)
            db.execute(text('''insert into conhecimento_operacoes
                (igreja_id,id,documento_id,versao_id,ator_id,tipo,fingerprint)
                values(:t,:id,:d,:v,:u,:k,:h)'''),receipt)
            return dict(operacao_id=payload.operacao_id,documento_id=did,versao_id=payload.versao_id,acao=kind)
    except IntegrityError as exc:
        # Avoid leaking conflicting IDs, FK metadata or document text.
        raise HTTPException(409,'Conflito editorial; atualize o documento') from exc


def insert_snapshot(db,t,uid,did,payload,previous):
    db.execute(text('''insert into conhecimento_versoes
        (id,igreja_id,documento_id,anterior_id,conteudo,origem,autor_id,publicos)
        values(:v,:t,:d,:previous,:content,:origin,:u,:audience)'''),
        dict(v=payload.versao_id,t=t,d=did,previous=previous,content=payload.conteudo,
             origin=payload.origem,u=uid,audience=payload.publicos))
    db.execute(text('''update conhecimento_documentos set rascunho_id=:v
        where igreja_id=:t and id=:d'''),dict(t=t,d=did,v=payload.versao_id))


def apply_action(db,t,uid,roles,kind,doc,current,payload):
    vid=current['id']; did=doc['id']
    params=dict(t=t,d=did,v=vid,u=uid)
    if kind=='revogar':
        if current['estado']!='revogada':
            db.execute(text("""update conhecimento_versoes set estado='revogada',
                revogador_id=:u,revogada_em=clock_timestamp() where igreja_id=:t and id=:v"""),params)
        db.execute(text('''update conhecimento_documentos
            set vigente_id=case when vigente_id=:v then null else vigente_id end,
                rascunho_id=case when rascunho_id=:v then null else rascunho_id end
            where igreja_id=:t and id=:d'''),params)
        return
    if doc['rascunho_id']!=vid:
        raise HTTPException(409,'Rascunho mudou; atualize o documento')
    if kind=='enviar-revisao':
        if not roles & PUBLICADORES and current['autor_id']!=uid:
            raise HTTPException(403,'Só quem escreveu o rascunho ou o administrador pode enviar')
        if current['estado'] not in {'rascunho','em_revisao'}:
            raise HTTPException(409,'Versão não pode entrar em revisão')
        db.execute(text("""update conhecimento_versoes set estado='em_revisao'
            where igreja_id=:t and id=:v"""),params)
    elif kind=='revisar':
        if current['estado']!='em_revisao':
            raise HTTPException(409,'Envie o snapshot para revisão')
        if current['revisada_por'] is None:
            db.execute(text('''update conhecimento_versoes set revisada_por=:u,
                revisada_em=clock_timestamp() where igreja_id=:t and id=:v'''),params)
    elif kind=='publicar':
        if (current['estado']!='em_revisao'
            or sorted(current['publicos'])!=payload.publicos
            or doc['vigente_id']!=payload.vigente_esperada_id):
            raise HTTPException(409,'Aprovação exige snapshot, público e vigência atuais')
        # Retire old version first to satisfy one-publication unique index.
        if doc['vigente_id'] is not None:
            db.execute(text("""update conhecimento_versoes set estado='substituida'
                where igreja_id=:t and documento_id=:d and id=:old"""),
                dict(t=t,d=did,old=doc['vigente_id']))
        db.execute(text("""update conhecimento_versoes set estado='publicada',
            aprovador_id=:u,aprovada_em=clock_timestamp(),publicada_em=clock_timestamp()
            where igreja_id=:t and id=:v"""),params)
        db.execute(text('''update conhecimento_documentos set vigente_id=:v,rascunho_id=null
            where igreja_id=:t and id=:d'''),params)
    else:
        raise HTTPException(422,'Ação editorial desconhecida')


def ler(db,user,vid):
    # No unauthorized title, snippet or count leaves the service: one statement both
    # authorizes and fetches, so a concurrent revoke cannot expose content.
    context = contexto_leitura(db, user)
    result=rows(db,f'''select v.id,v.documento_id,v.conteudo,v.hash,v.origem,v.autor_id,
        v.estado,v.publicos,v.criada_em,v.aprovador_id,v.aprovada_em,v.publicada_em,
        v.revisada_por,v.revisada_em,d.titulo,d.assunto
        from conhecimento_versoes v join conhecimento_documentos d
        on d.igreja_id=v.igreja_id and d.id=v.documento_id
        where v.igreja_id=:t and v.id=:v and {LEITURA_SQL}''',**context,v=vid)
    if not result:
        raise HTTPException(404,'Versão não encontrada')
    version = result[0]
    if not context['revisor']:
        for field in ('documento_id', 'revisada_em', 'revisada_por', 'autor_id', 'aprovador_id', 'aprovada_em'):
            version.pop(field, None)
        version['publicos'] = []
    return version


def buscar(db,user,consulta):
    """Um trecho por documento publicado que a pessoa já pode ler; título primeiro.

    Todas as palavras precisam aparecer, no começo de alguma palavra do documento.
    A permissão é conferida antes de comparar e na mesma consulta que lê: texto
    fechado não entra no trecho, na contagem nem no limite.
    """
    simples=re.sub(ACENTOS,'',unicodedata.normalize('NFKD',consulta)).lower()
    palavras=re.findall(r'\w+',simples)
    if not palavras:
        raise HTTPException(422,'Escreva uma palavra para buscar.')
    # "O que é?" só tem palavra vazia: nesse caso valem todas.
    uteis=[p for p in palavras if p not in VAZIAS] or palavras
    termos=[PLURAL.sub('',p) for p in dict.fromkeys(uteis)]
    achados=rows(db,f'''with autorizadas as materialized (
        select v.id,v.conteudo,v.publicada_em,d.titulo,d.assunto
        from conhecimento_versoes v join conhecimento_documentos d
        on d.igreja_id=v.igreja_id and d.id=v.documento_id
        where v.igreja_id=:t and v.estado='publicada' and d.vigente_id=v.id and {LEITURA_SQL})
        select id,titulo,conteudo from autorizadas
        where {SEM_ACENTO.format("concat_ws(' ',titulo,assunto,conteudo)")} ~* all(cast(:termos as text[]))
        order by {SEM_ACENTO.format('titulo')} ~* all(cast(:termos as text[])) desc,publicada_em desc,id
        limit :limite''',**contexto_leitura(db,user),acentos=ACENTOS,
        termos=[rf'\m{termo}' for termo in termos],limite=MAX_RESULTADOS)
    return [_trecho(achado,termos) for achado in achados]


def _trecho(achado,termos):
    """A parte do texto em volta da primeira palavra achada; só no título, o começo."""
    texto=unicodedata.normalize('NFC',achado['conteudo'])
    # Uma letra por letra: a posição achada sem acento vale no texto original.
    simples=''.join(unicodedata.normalize('NFKD',letra)[0] for letra in texto)
    palavra=re.search(rf"\b(?:{'|'.join(termos)})",simples,re.IGNORECASE)
    onde=palavra.start() if palavra else 0
    antes,depois=texto[:onde],texto[onde:]
    ordem=max(1,sum(bool(linha.strip()) for linha in texto[:onde+1].splitlines()))
    if len(antes)>100:
        antes='…'+re.sub(r'^\S*\s','',antes[-100:])
    if len(depois)>200:
        depois=re.sub(r'\s\S*$','',depois[:200])+'…'
    return dict(titulo=achado['titulo'],versao_id=achado['id'],secao=f'Parágrafo {ordem}',
                trecho=' '.join((antes+depois).split()),ordem=ordem)


def painel(db, user, pagina=1):
    """Página de metadados autorizados, sem conteúdo e sem consultas por versão.

    Rascunho só aparece para quem o escreveu e para o administrador, com título e
    ações. ``pendentes`` fica vazio: a chave existe porque a tela publicada a lê.
    """
    context = contexto_leitura(db, user)
    admin, editor = context['admin'], context['revisor']
    page_size = 20
    candidates = rows(db, f"""with numeradas as (
        select id,igreja_id,documento_id,autor_id,estado,publicos,criada_em,publicada_em,revisada_em,
            row_number() over (partition by documento_id order by criada_em,id) as numero,
            count(*) over (partition by documento_id) as total
        from conhecimento_versoes where igreja_id=:t
        ) select v.*,d.vigente_id,d.rascunho_id,
            vigente.numero as vigente_numero
        from numeradas v join conhecimento_documentos d
            on d.igreja_id=v.igreja_id and d.id=v.documento_id
        left join numeradas vigente on vigente.id=d.vigente_id
        where {LEITURA_SQL} or
            (:revisor and (v.publicada_em is not null or v.revisada_em is not null))
        order by v.criada_em desc,v.id desc limit :limite offset :offset""",
        **context, limite=page_size+1, offset=(pagina-1)*page_size)
    more = len(candidates) > page_size
    candidates = candidates[:page_size]
    readable = versoes_legiveis(db, user, [v['id'] for v in candidates], context)
    documents = {}
    for version_row in candidates:
        can_read = version_row['id'] in readable
        if not editor and not can_read:
            continue
        actions = []
        if editor:
            if version_row['id'] == version_row['rascunho_id']:
                if can_read:
                    actions.append('editar')
                if version_row['estado'] == 'rascunho':
                    actions.append('enviar-revisao')
                if version_row['estado'] == 'em_revisao':
                    if version_row['revisada_em'] is None:
                        actions.append('revisar')
                    if admin:
                        actions.append('publicar')
            elif version_row['id'] == version_row['vigente_id'] and version_row['rascunho_id'] is None:
                actions.append('editar')
            elif (can_read and version_row['numero'] == version_row['total']
                  and version_row['vigente_id'] is None and version_row['rascunho_id'] is None):
                actions.append('editar')  # nada no ar nem em rascunho: recomeça da mais recente
            if admin and version_row['estado'] not in {'revogada','substituida'}:
                actions.append('revogar')
        doc = documents.setdefault(version_row['documento_id'], dict(
            id=version_row['documento_id'], vigente_id=version_row['vigente_id'] if editor else None,
            vigente_numero=version_row['vigente_numero'] if editor else 1, pode_excluir=False, versoes=[]))
        fields = ('id','numero','estado','publicos','criada_em','publicada_em','revisada_em')
        metadata = {k: version_row[k] for k in fields}
        if not editor:
            # Only the current readable version is listed; hidden snapshots
            # must not influence its ordinal or expose editorial metadata.
            metadata.update(numero=1, publicos=[])
            metadata.pop('revisada_em')
        doc['versoes'].append(dict(metadata, pode_ler=can_read,
            acoes=actions, vigente=version_row['id'] == version_row['vigente_id']))
    # Hydrate labels only after authorization, in one bounded query.
    if documents:
        labels = rows(db, """select d.id,d.titulo,d.assunto,
            (select count(*) from conhecimento_versoes v where v.igreja_id=d.igreja_id
             and v.documento_id=d.id) as total_versoes from conhecimento_documentos d
            where igreja_id=:t and id=any(cast(:ids as uuid[]))""",
            t=context['t'], ids=list(documents))
        for label in labels:
            documents[label['id']].update(titulo=label['titulo'], assunto=label['assunto'])
            if admin:
                documents[label['id']]['total_versoes'] = label['total_versoes']
    for doc in documents.values():
        doc['versoes'].sort(key=lambda v: v['numero'])
    return dict(pode_criar=editor, responsavel_id=context['uid'] if editor else None,
        documentos=list(documents.values()), pendentes=[], pagina=pagina, tem_mais=more)
