"""Responsável operacional por setor. Caller faz commit.

Só ``conhecimento_oficial`` concede acesso (services/conhecimento.py); por isso só o
administrador define quem responde por ele.
Intervalos [inicio, fim): fim é o primeiro dia sem responsabilidade. A exclusão
GiST protege concorrência, inclusive entre atribuições de Pessoas diferentes.
Linha anulada (retificação) fica no histórico, mas não vale como vigente.
"""
from datetime import date
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from app.db.models import Pessoa
from app.datas import hoje_da_igreja


def _autor(db, user):
    tenant, uid = UUID(user.igreja_id), UUID(user.app_user_id)
    roles = set(db.execute(text("""select r.papel from app_users u join user_roles r
        on r.igreja_id=u.igreja_id and r.user_id=u.id
        where u.igreja_id=:t and u.id=:u and u.status='ativo'
        and r.papel in ('admin','pastor') for share of u,r"""), dict(t=tenant,u=uid)).scalars())
    if not roles:
        raise HTTPException(403, 'Somente admin ou pastor pode gerir responsabilidades')
    return tenant, uid, roles


def _exigir_admin_em_conhecimento(roles, *setores):
    # 409, não 403: na tela publicada, um 403 ao salvar troca a página inteira.
    if 'conhecimento_oficial' in setores and 'admin' not in roles:
        raise HTTPException(409, 'Só o administrador define o responsável por Conhecimento oficial.')


def _rows(db, sql, **params):
    return [dict(row) for row in db.execute(text(sql), params).mappings()]


def vigentes_em(db, *, igreja_id: UUID, em: date, setor: str | None = None):
    """Consulta interna explícita por tenant; o caller autoriza o uso dos dados."""
    if not isinstance(igreja_id, UUID):
        raise ValueError('igreja_id deve ser UUID')
    return _rows(db, """select * from responsabilidades_setor where igreja_id=:t
        and anulada_em is null and inicio<=:em and (fim is null or fim>:em)
        and (:setor is null or setor=:setor) order by setor,inicio,id""",
        t=igreja_id, em=em, setor=setor)


def capacidades(db, user, *, escrita_habilitada: bool):
    """Papel vivo como na listagem. A retificação usa a mesma guarda de escrita,
    então só é anunciada quando ela está aberta (nunca com a escrita fechada)."""
    _autor(db, user)
    aberta = bool(escrita_habilitada)
    return {'escrita_habilitada': aberta, 'retificacao_disponivel': aberta}


def listar(db, user, *, em=None, setor=None, limit=50, offset=0, ciente_anulacao=False):
    """Histórico completo só para tela que entende anulação; sem o sinal, as linhas
    anuladas saem antes da paginação (a tela antiga as mostraria como vigentes)."""
    tenant, *_ = _autor(db,user)
    return _rows(db, """select * from responsabilidades_setor where igreja_id=:t
        and (:ciente or anulada_em is null)
        and (:em is null or (anulada_em is null and inicio<=cast(:em as date) and (fim is null or fim>cast(:em as date))))
        and (:setor is null or setor=:setor) order by setor,inicio,id limit :limit offset :offset""",
        t=tenant, em=em, setor=setor, limit=limit, offset=offset, ciente=ciente_anulacao)


def atribuir(db, user, payload):
    tenant, uid, roles = _autor(db,user)
    _exigir_admin_em_conhecimento(roles, payload.setor)
    return _inserir(db, tenant, uid, payload)


def _inserir(db, tenant, uid, payload, retifica_id=None):
    if payload.fim is not None and payload.fim <= payload.inicio:
        raise HTTPException(422, 'Fim deve ser posterior ao início')
    pessoa = db.scalar(select(Pessoa).where(Pessoa.igreja_id==tenant,
        Pessoa.id==payload.pessoa_id).with_for_update().execution_options(populate_existing=True))
    if pessoa is None or pessoa.arquivada_em is not None:
        raise HTTPException(404, 'Pessoa ativa não encontrada')
    try:
        with db.begin_nested():
            return _rows(db, """insert into responsabilidades_setor
                (igreja_id,pessoa_id,setor,inicio,fim,atribuida_por,retifica_id)
                values(:t,:p,:setor,:inicio,:fim,:u,:r) returning *""",
                t=tenant,p=pessoa.id,setor=payload.setor,inicio=payload.inicio,fim=payload.fim,u=uid,
                r=retifica_id)[0]
    except IntegrityError as exc:
        if getattr(exc.orig,'pgcode',None)=='23P01':
            raise HTTPException(409, 'Setor já possui responsável no período') from exc
        raise


def encerrar(db, user, responsabilidade_id, fim):
    tenant, uid, roles = _autor(db,user)
    found = _rows(db, """select * from responsabilidades_setor
        where igreja_id=:t and id=:id for update""", t=tenant,id=responsabilidade_id)
    if not found:
        raise HTTPException(404, 'Responsabilidade não encontrada')
    row = found[0]
    _exigir_admin_em_conhecimento(roles, row['setor'])
    if row['anulada_em'] is not None:
        raise HTTPException(409, 'Responsabilidade anulada não pode ser encerrada')
    if row['encerrada_em'] is not None:
        if row['fim'] == fim:
            return row
        raise HTTPException(409, 'Responsabilidade já encerrada')
    if fim < hoje_da_igreja():
        raise HTTPException(422, 'Fim não pode ser retroativo (America/Sao_Paulo)')
    if fim <= row['inicio'] or (row['fim'] is not None and fim > row['fim']):
        raise HTTPException(422, 'Encerramento deve reduzir a vigência sem eliminar o período')
    return _rows(db, """update responsabilidades_setor set fim=:fim,
        encerrada_por=:u,encerrada_em=clock_timestamp()
        where igreja_id=:t and id=:id returning *""", t=tenant,id=responsabilidade_id,fim=fim,u=uid)[0]


def retificar(db, user, responsabilidade_id, motivo, correcao=None):
    """Anula a linha errada (autor, motivo, hora do servidor) e, opcionalmente,
    grava a correção na mesma transação. Qualquer erro desfaz as duas coisas:
    o router só faz commit no sucesso."""
    tenant, uid, roles = _autor(db,user)
    found = _rows(db, """select * from responsabilidades_setor
        where igreja_id=:t and id=:id for update""", t=tenant,id=responsabilidade_id)
    if not found:
        raise HTTPException(404, 'Responsabilidade não encontrada')
    _exigir_admin_em_conhecimento(roles, found[0]['setor'], correcao.setor if correcao else None)
    if found[0]['anulada_em'] is not None:
        raise HTTPException(409, 'Responsabilidade já anulada')
    if correcao is not None and correcao.fim is not None and correcao.fim <= correcao.inicio:
        raise HTTPException(422, 'Fim deve ser posterior ao início')
    anulada = _rows(db, """update responsabilidades_setor set anulada_por=:u, anulacao_motivo=:m
        where igreja_id=:t and id=:id returning *""", t=tenant,id=responsabilidade_id,u=uid,m=motivo)[0]
    nova = None
    if correcao is not None:
        nova = _inserir(db, tenant, uid, correcao, retifica_id=anulada['id'])
    return {'anulada': anulada, 'correcao': nova}
