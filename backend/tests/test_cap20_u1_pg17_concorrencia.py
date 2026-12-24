"""Concorrência do CAP20 U1 em PostgreSQL 17. PREPARADAS; exigem banco descartável.

Sem ``RLS_TEST_DATABASE_URL`` tudo é pulado (guard D5.1 do ``conftest_rls``).
Reaproveita o banco modelo e os clones de ``test_cap20_u1_pg17``. As disputas
usam barreiras determinísticas: um lock consultivo segurado pelo teste ou uma
escrita não confirmada, e espera observada em ``pg_stat_activity`` antes de
soltar. Toda espera tem limite; estourar o limite é falha, nunca pulo.
Dados fictícios. A anulação só existe com R4; sem R4 o pastor é sempre negado.
"""
from __future__ import annotations

import threading
import time
import uuid

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from app.datas import hoje_da_igreja
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_cap07a_responsabilidades_pg17 import CHURCH_A, PESSOA_A1, USERS
from tests.test_cap20_u1_pg17 import (  # noqa: F401 - fixtures reutilizadas
    _auth,
    _create,
    _publish,
    client,
    engine,
    template,
)

pytestmark = pytest.mark.rls_integration

WAIT = 10.0  # limite de cada barreira e de cada espera por thread
ADVISORY = ("advisory",)
ROW = ("transactionid", "tuple")


class _Call(threading.Thread):
    """Executa uma chamada e guarda resultado ou exceção (500 vira exceção)."""

    def __init__(self, fn):
        super().__init__(daemon=True)
        self.fn, self.result, self.error = fn, None, None

    def run(self):
        try:
            self.result = self.fn()
        except BaseException as exc:  # noqa: BLE001 - reportado na asserção
            self.error = exc

    def outcome(self):
        self.join(WAIT * 2)
        assert not self.is_alive(), "chamada não terminou no limite"
        assert self.error is None, repr(self.error)
        return self.result


def _waiters(engine, events) -> int:
    with engine.connect() as conn:
        return conn.scalar(text(
            "select count(*) from pg_stat_activity where datname=current_database() "
            "and pid<>pg_backend_pid() and wait_event_type='Lock' "
            "and wait_event=any(:e)"), {"e": list(events)})


def _await_waiters(engine, count, events):
    deadline = time.monotonic() + WAIT
    while time.monotonic() < deadline:
        if _waiters(engine, events) >= count:
            return
        time.sleep(0.02)
    raise AssertionError(f"barreira: esperava {count} sessão(ões) em {events}")


class _Holder:
    """Transação do teste que segura um lock até ``release``."""

    def __init__(self, engine):
        self.conn = engine.connect()
        self.tx = self.conn.begin()
        self.conn.execute(text("set local lock_timeout='15s'"))

    def run(self, sql, **params):
        return self.conn.execute(text(sql), params)

    def release(self, commit=False):
        if self.tx.is_active:
            self.tx.commit() if commit else self.tx.rollback()
        self.conn.close()


def _document_lock(engine, did) -> _Holder:
    holder = _Holder(engine)
    holder.run("select pg_advisory_xact_lock(hashtextextended(:k,0))",
               k=f"conhecimento-documento:{CHURCH_A}:{did}")
    return holder


def _post(client, user, did, step, **body):
    payload = dict(operacao_id=str(uuid.uuid4()), **body)
    call = _Call(lambda: client.post(f"/conhecimento/documentos/{did}/{step}",
                                     json=payload, headers=_auth(user)))
    call.operacao_id = payload["operacao_id"]
    return call


def _state(engine, did):
    with engine.connect() as conn:
        versions = dict(conn.execute(text(
            "select id, estado from conhecimento_versoes where documento_id=:d"),
            {"d": did}).all())
        doc = conn.execute(text(
            "select vigente_id, rascunho_id from conhecimento_documentos where id=:d"),
            {"d": did}).one()
        receipts = conn.execute(text(
            "select id, tipo from conhecimento_operacoes where documento_id=:d"),
            {"d": did}).all()
    return versions, doc, receipts


def _in_review(client, user="admin_a", responsible=None):
    response, ids, _ = _create(client, user, responsible)
    assert response.status_code == 200, response.text
    answer = client.post(
        f"/conhecimento/documentos/{ids['id']}/enviar-revisao", headers=_auth(user),
        json=dict(operacao_id=str(uuid.uuid4()), versao_id=ids["versao_id"]))
    assert answer.status_code == 200, answer.text
    return uuid.UUID(ids["id"]), uuid.UUID(ids["versao_id"])


def _extra_version_in_review(engine, did) -> uuid.UUID:
    """Segunda versão em revisão do mesmo documento, gravada fora do serviço."""
    vid = uuid.uuid4()
    with engine.begin() as conn:
        conn.execute(text(
            "insert into conhecimento_versoes(id,igreja_id,documento_id,conteudo,origem,"
            "autor_id,publicos) values (:v,:t,:d,'Texto fictício B','Origem fictícia',"
            ":u,array['papel:membro'])"),
            {"v": vid, "t": CHURCH_A, "d": did, "u": USERS["admin_a"][0]})
        conn.execute(text("update conhecimento_versoes set estado='em_revisao' where id=:v"),
                     {"v": vid})
    return vid


PUBLISH_SQL = ("update conhecimento_versoes set estado='publicada', aprovador_id=:u, "
               "aprovada_em=clock_timestamp(), publicada_em=clock_timestamp() where id=:v")


def test_simultaneous_publications_of_one_version_admit_one(client, engine):
    did, vid = _in_review(client)
    holder = _document_lock(engine, did)
    calls = []
    try:
        for expected_waiters in (1, 2):  # fila FIFO do lock consultivo
            calls.append(_post(client, "admin_a", did, "publicar", versao_id=str(vid),
                               publicos=["papel:membro"], vigente_esperada_id=None))
            calls[-1].start()
            _await_waiters(engine, expected_waiters, ADVISORY)
    finally:
        holder.release()
    first, second = (call.outcome() for call in calls)
    assert (first.status_code, second.status_code) == (200, 409), (first.text, second.text)
    versions, doc, receipts = _state(engine, did)
    assert versions == {vid: "publicada"}
    assert tuple(doc) == (vid, None)
    published = [r.id for r in receipts if r.tipo == "publicar"]
    assert published == [uuid.UUID(calls[0].operacao_id)]


@pytest.mark.parametrize("first_outcome", ["commit", "rollback"])
def test_unique_publication_index_waits_for_the_competing_writer(client, engine, first_outcome):
    did, vid = _in_review(client)
    other = _extra_version_in_review(engine, did)
    first = _Holder(engine)
    try:
        first.run(PUBLISH_SQL, u=USERS["admin_a"][0], v=other)

        def compete():
            with engine.connect() as conn, conn.begin():
                conn.execute(text("set local lock_timeout='15s'"))
                conn.execute(text(PUBLISH_SQL), {"u": USERS["admin_a"][0], "v": vid})
            return "committed"

        second = _Call(compete)
        second.start()
        _await_waiters(engine, 1, ROW)
    finally:
        first.release(commit=first_outcome == "commit")
    second.join(WAIT * 2)
    assert not second.is_alive()
    with engine.connect() as conn:
        published = conn.execute(text(
            "select id from conhecimento_versoes where documento_id=:d and estado='publicada'"),
            {"d": did}).scalars().all()
    if first_outcome == "commit":
        assert isinstance(second.error, DBAPIError), repr(second.error)
        assert second.error.orig.pgcode == "23505"
        assert published == [other]
    else:  # a disputa desfeita não pode recusar a outra publicação
        assert second.error is None and second.result == "committed"
        assert published == [vid]


def test_unique_conflict_inside_the_service_answers_409_and_writes_nothing(client, engine):
    did, vid = _in_review(client)
    other = _extra_version_in_review(engine, did)
    before = _state(engine, did)
    rival = _Holder(engine)
    try:
        rival.run(PUBLISH_SQL, u=USERS["admin_a"][0], v=other)
        call = _post(client, "admin_a", did, "publicar", versao_id=str(vid),
                     publicos=["papel:membro"], vigente_esperada_id=None)
        call.start()
        _await_waiters(engine, 1, ROW)
    finally:
        rival.release(commit=True)
    response = call.outcome()
    assert response.status_code == 409, response.text
    assert "conhecimento_" not in response.text and "Texto fictício" not in response.text
    versions, doc, receipts = _state(engine, did)
    assert versions == {vid: "em_revisao", other: "publicada"}
    assert tuple(doc) == tuple(before[1]) and receipts == before[2]


def _published_with_draft_in_review(client):
    ids = _publish(client)
    did, v1, v2 = ids["id"], ids["versao_id"], str(uuid.uuid4())
    edit = client.post(f"/conhecimento/documentos/{did}/rascunhos", headers=_auth("admin_a"),
                       json=dict(operacao_id=str(uuid.uuid4()), versao_id=v2, anterior_id=v1,
                                 conteudo="Texto fictício novo", origem="Origem fictícia",
                                 publicos=["papel:membro"]))
    assert edit.status_code == 200, edit.text
    review = client.post(f"/conhecimento/documentos/{did}/enviar-revisao",
                         headers=_auth("admin_a"),
                         json=dict(operacao_id=str(uuid.uuid4()), versao_id=v2))
    assert review.status_code == 200, review.text
    return uuid.UUID(did), uuid.UUID(v1), uuid.UUID(v2)


@pytest.mark.parametrize("order", [("publicar", "revogar"), ("revogar", "publicar")])
def test_publication_and_revocation_serialize_in_queue_order(client, engine, order):
    did, v1, v2 = _published_with_draft_in_review(client)
    requests = {
        "publicar": lambda: _post(client, "admin_a", did, "publicar", versao_id=str(v2),
                                  publicos=["papel:membro"], vigente_esperada_id=str(v1)),
        "revogar": lambda: _post(client, "admin_a", did, "revogar", versao_id=str(v1)),
    }
    holder = _document_lock(engine, did)
    calls = {}
    try:
        for position, kind in enumerate(order, start=1):
            calls[kind] = requests[kind]()
            calls[kind].start()
            _await_waiters(engine, position, ADVISORY)
    finally:
        holder.release()
    status = {kind: call.outcome().status_code for kind, call in calls.items()}
    versions, doc, receipts = _state(engine, did)
    member = {v: client.get(f"/conhecimento/versoes/{v}", headers=_auth("membro_a")).status_code
              for v in (v1, v2)}
    if order[0] == "publicar":
        assert status == {"publicar": 200, "revogar": 200}
        assert versions == {v1: "revogada", v2: "publicada"}
        assert tuple(doc) == (v2, None)
        assert member == {v1: 404, v2: 200}
    else:  # a vigência esperada deixou de existir: publicar recusa sem gravar
        assert status == {"revogar": 200, "publicar": 409}
        assert versions == {v1: "revogada", v2: "em_revisao"}
        assert tuple(doc) == (None, v2)
        assert member == {v1: 404, v2: 404}
    kinds = [r.tipo for r in receipts]  # recibo só para operação que deu 200
    assert kinds.count("publicar") == 1 + (status["publicar"] == 200)  # 1 = v1 inicial
    assert kinds.count("revogar") == 1


def _has_annulment(engine) -> bool:
    with engine.connect() as conn:
        return conn.scalar(text(
            "select exists(select 1 from information_schema.columns "
            "where table_name='responsabilidades_setor' and column_name='anulada_em')"))


def _pastor_responsible(engine) -> uuid.UUID:
    with engine.begin() as conn:
        conn.execute(text("update app_users set pessoa_id=:p where id=:u"),
                     {"p": PESSOA_A1, "u": USERS["pastor_a"][0]})
        return conn.scalar(text(
            "insert into responsabilidades_setor"
            "(igreja_id,pessoa_id,setor,inicio,atribuida_por) "
            "values (:t,:p,'conhecimento_oficial',:i,:u) returning id"),
            {"t": CHURCH_A, "p": PESSOA_A1, "i": hoje_da_igreja(),
             "u": USERS["admin_a"][0]})


ANNUL_SQL = ("update responsabilidades_setor set anulada_por=:u, "
             "anulacao_motivo='anulação fictícia concorrente' where id=:i")


def _reviewed_by(engine, vid):
    with engine.connect() as conn:
        return conn.scalar(text("select revisada_por from conhecimento_versoes where id=:v"),
                           {"v": vid})


@pytest.mark.parametrize("order", ["revisao_antes", "anulacao_confirmada_antes",
                                   "anulacao_desfeita_antes"])
def test_pastor_review_and_r4_annulment_serialize(client, engine, order):
    assignment = _pastor_responsible(engine)
    did, vid = _in_review(client, "admin_a", responsible="pastor_a")
    pastor = USERS["pastor_a"][0]
    review = _post(client, "pastor_a", did, "revisar", versao_id=str(vid))
    if not _has_annulment(engine):  # base sem R4: pastor sempre negado, sem disputa
        review.start()
        assert review.outcome().status_code == 403
        assert _reviewed_by(engine, vid) is None
        return
    admin = USERS["admin_a"][0]
    if order == "revisao_antes":
        holder = _document_lock(engine, did)
        try:
            review.start()  # passa pela vigência com FOR SHARE e espera o documento
            _await_waiters(engine, 1, ADVISORY)

            def annul():
                with engine.connect() as conn, conn.begin():
                    conn.execute(text("set local lock_timeout='15s'"))
                    conn.execute(text(ANNUL_SQL), {"u": admin, "i": assignment})
                return "committed"

            annulment = _Call(annul)
            annulment.start()
            _await_waiters(engine, 1, ROW)  # anulação espera a revisão em curso
        finally:
            holder.release()
        assert review.outcome().status_code == 200
        assert annulment.outcome() == "committed"
        assert _reviewed_by(engine, vid) == pastor
        late = _post(client, "pastor_a", did, "revisar", versao_id=str(vid))
        late.start()
        assert late.outcome().status_code == 403  # depois da anulação, negado
        return
    annulment = _Holder(engine)
    try:
        annulment.run(ANNUL_SQL, u=admin, i=assignment)
        review.start()  # FOR SHARE espera a anulação não confirmada
        _await_waiters(engine, 1, ROW)
    finally:
        annulment.release(commit=order == "anulacao_confirmada_antes")
    response = review.outcome()
    if order == "anulacao_confirmada_antes":
        assert response.status_code == 403, response.text
        assert _reviewed_by(engine, vid) is None
        assert not [r for r in _state(engine, did)[2] if r.tipo == "revisar"]
    else:  # anulação desfeita não pode negar por engano
        assert response.status_code == 200, response.text
        assert _reviewed_by(engine, vid) == pastor


def test_reads_do_not_wait_for_a_writer(client, engine):
    """Trocar papéis ou editar a ficha segura as linhas; quem só lê não espera."""
    assignment = _pastor_responsible(engine)
    _, vid = _in_review(client)
    pastor = USERS["pastor_a"][0]
    writer = _Holder(engine)
    try:
        writer.run("select id from app_users where id=:u for update", u=pastor)
        writer.run("select papel from user_roles where user_id=:u for update", u=pastor)
        writer.run("select id from pessoas where id=:p for update", p=PESSOA_A1)
        writer.run("select id from responsabilidades_setor where id=:i for update", i=assignment)
        for path in (f"/conhecimento/versoes/{vid}", "/conhecimento/documentos"):
            read = _Call(lambda path=path: client.get(path, headers=_auth("pastor_a")))
            read.start()
            read.join(WAIT)
            assert not read.is_alive(), f"{path} ficou esperando a gravação"
            assert read.outcome().status_code == 200
    finally:
        writer.release()


def test_lock_clash_in_a_write_asks_to_try_again(client, engine):
    """Choque real: o pedido trava a conta e espera a ficha; o teste faz o contrário."""
    _pastor_responsible(engine)
    rival = _Holder(engine)
    try:
        rival.run("select id from pessoas where id=:p for update", p=PESSOA_A1)
        call = _Call(lambda: _create(client, "pastor_a")[0])
        call.start()
        _await_waiters(engine, 1, ROW)
        # O pedido espera há mais tempo, então é ele que o PostgreSQL desfaz.
        rival.run("select id from app_users where id=:u for update", u=USERS["pastor_a"][0])
    finally:
        rival.release()
    response = call.outcome()
    assert (response.status_code, response.json()) == (
        409, {"detail": "Outra alteração estava em andamento. Tente de novo."})
    assert _create(client, "pastor_a")[0].status_code == 200
