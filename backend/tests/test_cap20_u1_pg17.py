"""Provas PostgreSQL 17 do CAP20 U1. PREPARADAS; exigem banco descartável.

Sem ``RLS_TEST_DATABASE_URL`` tudo é pulado (guard D5.1 do ``conftest_rls``).
Um banco modelo recebe toda a cadeia ativa de ``backend/migrations`` pelo
aplicador real e dados fictícios; cada teste usa um clone próprio. Na base
integrada a cadeia traz convites, que neste espelho precisa recusar com 55000
de forma atômica (``tests.cap20_u1_cadeia``): a chave de consolidacoes não é
fabricada e convites fica como pendência explícita e única. Vale nas
duas bases: sem R4 o pastor é sempre negado, com R4 valem vigência e anulação.
Não substituem a leitura K1-K4 do catálogo publicado.
"""
from __future__ import annotations

import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import timedelta

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session, sessionmaker

import app.db.session  # noqa: F401 - registra o seam de tenant
from app.datas import hoje_da_igreja
from app.db.session import get_db
from app.services import tenant_deletion as lifecycle
from app.services.clerk import get_clerk_client
from scripts import migrate
from tests.cap20_u1_cadeia import CONVITES, PENDENCIA_ESPELHO_CI, aplicar_cadeia_espelho_ci
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_cap07a_responsabilidades_pg17 import (
    CHURCH_A,
    CHURCH_B,
    PESSOA_A1,
    USERS,
    _apply,
    _PREAMBLE,
    _seed,
    _TokenClerk,
)

pytestmark = pytest.mark.rls_integration

TARGET = "20261018_130000_conhecimento_oficial.sql"
TABLES = ("conhecimento_documentos", "conhecimento_versoes", "conhecimento_operacoes")


@pytest.fixture(scope="module")
def template(rls_database_url: str) -> Iterator[str]:  # noqa: F811
    name = f"cap20u1_modelo_{uuid.uuid4().hex[:8]}"
    admin = create_engine(rls_database_url, isolation_level="AUTOCOMMIT", future=True)
    with admin.connect() as conn:
        conn.exec_driver_sql(f'create database "{name}"')
    url = make_url(rls_database_url).set(database=name)
    engine = create_engine(url, future=True)
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql(_PREAMBLE)
        libpq = url.set(drivername="postgresql").render_as_string(hide_password=False)
        aplicar_cadeia_espelho_ci(engine, libpq, aplicar=_apply)
        _seed(engine)
        engine.dispose()
        yield name
    finally:
        engine.dispose()
        with admin.connect() as conn:
            conn.exec_driver_sql(f'drop database if exists "{name}" with (force)')
        admin.dispose()


@pytest.fixture()
def engine(rls_database_url: str, template: str):  # noqa: F811
    name = f"cap20u1_{uuid.uuid4().hex[:8]}"
    admin = create_engine(rls_database_url, isolation_level="AUTOCOMMIT", future=True)
    with admin.connect() as conn:
        conn.exec_driver_sql(f'create database "{name}" template "{template}"')
    clone = create_engine(make_url(rls_database_url).set(database=name), future=True)
    try:
        yield clone
    finally:
        clone.dispose()
        with admin.connect() as conn:
            conn.exec_driver_sql(f'drop database if exists "{name}" with (force)')
        admin.dispose()


@pytest.fixture()
def client(engine) -> Iterator[TestClient]:
    from app.routers.conhecimento import router

    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False, future=True)
    application = FastAPI()
    application.include_router(router)

    def _db():
        with factory() as db:
            yield db

    application.dependency_overrides[get_db] = _db
    application.dependency_overrides[get_clerk_client] = lambda: _TokenClerk()
    with TestClient(application) as http:
        yield http


def _auth(user: str) -> dict[str, str]:
    return {"Authorization": f"Bearer clerk-cap07a-{user}"}


def _create(client, user="admin_a", responsible=None, publicos=("papel:membro",)):
    ids = {"id": str(uuid.uuid4()), "versao_id": str(uuid.uuid4())}
    body = dict(ids, operacao_id=str(uuid.uuid4()), titulo="Título fictício",
                assunto="Assunto fictício", conteudo="Texto fictício",
                origem="Origem fictícia", publicos=list(publicos),
                responsavel_id=str(USERS[responsible or user][0]))
    return client.post("/conhecimento/documentos", json=body, headers=_auth(user)), ids, body


def _publish(client, user="admin_a"):
    response, ids, _ = _create(client, user)
    assert response.status_code == 200, response.text
    for step, extra in (("enviar-revisao", {}), ("publicar", {
            "publicos": ["papel:membro"], "vigente_esperada_id": None})):
        answer = client.post(
            f"/conhecimento/documentos/{ids['id']}/{step}", headers=_auth(user),
            json=dict(operacao_id=str(uuid.uuid4()), versao_id=ids["versao_id"], **extra))
        assert answer.status_code == 200, answer.text
    return ids


def _digest(engine, church=None) -> dict[str, str]:
    out = {}
    with engine.connect() as conn:
        for table in ("igrejas", "app_users", *TABLES):
            column = "id" if table == "igrejas" else "igreja_id"
            where = f" where t.{column} = '{church}'" if church else ""
            out[table] = conn.scalar(text(
                "select md5(coalesce(string_agg(t::text, '|' order by t::text), '')) "
                f"from public.{table} t{where}"))
    return out


def _count(engine, table, church) -> int:
    with engine.connect() as conn:
        return conn.scalar(text(
            f"select count(*) from public.{table} where igreja_id=:t"), {"t": church})


def _platform_account(engine, user="admin_a") -> uuid.UUID:
    uid = USERS[user][0]
    with engine.begin() as conn:
        conn.execute(text(
            "insert into platform_admins(id, app_user_id, email) values (:i, :u, :e)"),
            {"i": uuid.uuid4(), "u": uid, "e": "plataforma@example.invalid"})
    return uid


def _delete(engine, church, account):
    with Session(engine, future=True) as db:
        lifecycle.delete_tenant_locally(
            db, church, lifecycle.TenantDeletionActor(account, None))
        db.commit()


@contextmanager
def _as_tenant(engine, church):
    with Session(engine, future=True) as db, db.begin():
        if church:
            db.execute(text("select set_config('app.tenant_igreja_id', :t, true)"),
                       {"t": str(church)})
        db.execute(text("select set_config('role', 'authenticated', true)"))
        yield db


def test_ci_mirror_keeps_u1_and_explicit_convites_pending(engine):
    with engine.connect() as conn:
        names = set(conn.scalars(text("select name from public.schema_migrations")))
        assert conn.scalar(text("select to_regclass('public.consolidacao_convites')")) is None
        for table in TABLES:
            assert conn.scalar(text("select to_regclass(:t)"), {"t": table}) is not None
    assert TARGET in names and CONVITES not in names
    assert tuple(migrate.pending(migrate.migration_files(), names)) == PENDENCIA_ESPELHO_CI


def test_flow_audience_and_isolation(client):
    ids = _publish(client)
    url = f"/conhecimento/versoes/{ids['versao_id']}"
    assert client.get(url, headers=_auth("membro_a")).status_code == 200
    # O administrador lê mesmo fora do público; outra igreja, nunca.
    assert client.get(url, headers=_auth("admin_a")).status_code == 200
    assert client.get(url, headers=_auth("admin_b")).status_code == 404
    other = client.get("/conhecimento/documentos", headers=_auth("admin_b")).json()
    assert other["documentos"] == [] and other["pendentes"] == []
    body = dict(operacao_id=str(uuid.uuid4()), versao_id=ids["versao_id"])
    revoke = f"/conhecimento/documentos/{ids['id']}/revogar"
    assert client.post(revoke, json=body, headers=_auth("admin_b")).status_code == 404
    assert client.post(revoke, json=body, headers=_auth("membro_a")).status_code == 403
    assert client.post(revoke, json=body, headers=_auth("admin_a")).status_code == 200
    assert client.get(url, headers=_auth("membro_a")).status_code == 404


def test_same_operation_replays_and_other_data_conflicts(client, engine):
    response, _, body = _create(client)
    again = client.post("/conhecimento/documentos", json=body, headers=_auth("admin_a"))
    assert again.status_code == 200 and again.json() == response.json()
    changed = client.post("/conhecimento/documentos", headers=_auth("admin_a"),
                          json=dict(body, conteudo="Outro texto fictício"))
    assert changed.status_code == 409
    assert _count(engine, "conhecimento_documentos", CHURCH_A) == 1


@pytest.mark.parametrize("status", [None, "convidado", "revogado"])
def test_non_active_account_is_refused(client, engine, status):
    with engine.begin() as conn:
        conn.execute(text("update app_users set status=:s where id=:u"),
                     {"s": status, "u": USERS["admin_a"][0]})
    response, _, _ = _create(client)
    assert response.status_code in {401, 403}
    assert _count(engine, "conhecimento_documentos", CHURCH_A) == 0


def test_pastor_validity_follows_the_base(client, engine):
    with engine.begin() as conn:
        conn.execute(text("update app_users set pessoa_id=:p where id=:u"),
                     {"p": PESSOA_A1, "u": USERS["pastor_a"][0]})
        has_annulment = conn.scalar(text(
            "select exists(select 1 from information_schema.columns "
            "where table_name='responsabilidades_setor' and column_name='anulada_em')"))
    assert _create(client, "pastor_a")[0].status_code == 403
    today = hoje_da_igreja()

    def assign(start, end=None):
        with engine.begin() as conn:
            return conn.scalar(text(
                "insert into responsabilidades_setor"
                "(igreja_id,pessoa_id,setor,inicio,fim,atribuida_por) "
                "values (:t,:p,'conhecimento_oficial',:i,:f,:u) returning id"),
                {"t": CHURCH_A, "p": PESSOA_A1, "i": start, "f": end,
                 "u": USERS["admin_a"][0]})

    assign(today - timedelta(days=30), today)  # fim exclusivo
    assert _create(client, "pastor_a")[0].status_code == 403
    current = assign(today)  # início inclusivo
    expected = 200 if has_annulment else 403  # sem R4 o pastor é sempre negado
    assert _create(client, "pastor_a")[0].status_code == expected
    if has_annulment:
        with engine.begin() as conn:
            conn.execute(text(
                "update responsabilidades_setor set anulada_por=:u, "
                "anulacao_motivo='anulação fictícia' where id=:i"),
                {"u": USERS["admin_a"][0], "i": current})
        assert _create(client, "pastor_a")[0].status_code == 403


def test_rls_and_grants_hold_for_the_tenant_role(client, engine):
    _publish(client)
    # Controle positivo: sem ele, um papel que não enxerga nada passaria.
    with _as_tenant(engine, CHURCH_A) as db:
        assert [db.scalar(text(f"select count(*) from {table}")) for table in TABLES] == [1, 1, 3]
    for church in (CHURCH_B, None):
        with _as_tenant(engine, church) as db:
            for table in TABLES:
                assert db.scalar(text(f"select count(*) from {table}")) == 0
    for table in TABLES:
        with pytest.raises(DBAPIError) as refused:
            with _as_tenant(engine, CHURCH_A) as db:
                db.execute(text(f"delete from {table}"))
        assert refused.value.orig.pgcode == "42501"


@pytest.mark.parametrize("statement", [
    "update conhecimento_versoes set conteudo='outro'",
    "update conhecimento_versoes set publicos=array['institucional_publico']",
    "update conhecimento_versoes set aprovador_id=null, aprovada_em=null",
    "update conhecimento_versoes set estado='rascunho'",
])
def test_published_snapshot_is_immutable_even_for_owner(client, engine, statement):
    _publish(client)
    before = _digest(engine)
    with pytest.raises(DBAPIError) as refused:
        with engine.begin() as conn:
            conn.execute(text(statement))
    assert refused.value.orig.pgcode == "23514"
    assert _digest(engine) == before


def test_church_deletion_cascades_and_preserves_other_church(client, engine):
    _publish(client)
    _publish(client, "admin_b")
    account = _platform_account(engine)
    other = _digest(engine, CHURCH_B)
    _delete(engine, CHURCH_A, account)
    for table in TABLES:
        assert _count(engine, table, CHURCH_A) == 0
    with engine.connect() as conn:  # exclusão parcial não pode passar
        assert conn.scalar(text("select count(*) from igrejas where id=:t"),
                           {"t": CHURCH_A}) == 0
    assert _digest(engine, CHURCH_B) == other
    with engine.connect() as conn:
        assert conn.execute(text("select igreja_id from app_users where id=:u"),
                            {"u": account}).one() == (None,)


def test_failure_after_editorial_cleanup_rolls_everything_back(client, engine, monkeypatch):
    _publish(client)
    account = _platform_account(engine)
    before = _digest(engine)

    cleaned = []
    original = lifecycle._delete_editorial_dependencies

    def cleanup(db, church):
        original(db, church)
        cleaned.append(_count_in(db, church))

    def fail(self, instance):
        raise RuntimeError("falha fictícia depois da limpeza")

    monkeypatch.setattr(lifecycle, "_delete_editorial_dependencies", cleanup)
    monkeypatch.setattr(Session, "delete", fail)
    with pytest.raises(RuntimeError):
        _delete(engine, CHURCH_A, account)
    assert cleaned == [[0, 0, 0]]  # a limpeza aconteceu antes da falha
    assert _digest(engine) == before


def _count_in(db, church):
    return [db.scalar(text(f"select count(*) from public.{t} where igreja_id=:t"),
                      {"t": church}) for t in TABLES]


def test_previous_code_blocks_then_current_code_completes(client, engine, monkeypatch):
    _publish(client)
    account = _platform_account(engine)
    before = _digest(engine)
    with monkeypatch.context() as previous:
        previous.setattr(lifecycle, "_delete_editorial_dependencies", lambda db, t: None)
        with pytest.raises(DBAPIError) as blocked:
            _delete(engine, CHURCH_A, account)
    assert blocked.value.orig.pgcode == "23503"
    assert _digest(engine) == before
    _delete(engine, CHURCH_A, account)
    assert _count(engine, "conhecimento_documentos", CHURCH_A) == 0


def test_previous_code_without_preserved_account_is_all_or_nothing(client, engine, monkeypatch):
    """Sem conta preservada a cascata pode concluir: registrar qual caso ocorreu."""
    _publish(client)
    before, other = _digest(engine), _digest(engine, CHURCH_B)
    monkeypatch.setattr(lifecycle, "_delete_editorial_dependencies", lambda db, t: None)
    try:
        _delete(engine, CHURCH_A, None)
    except DBAPIError:
        assert _digest(engine) == before
        print("código anterior: exclusão BLOQUEADA, dados preservados")
    else:
        assert [_count(engine, t, CHURCH_A) for t in TABLES] == [0, 0, 0]
        print("código anterior: exclusão CONCLUÍDA por cascata")
    assert _digest(engine, CHURCH_B) == other


def test_reset_removes_editorial_records_of_every_church(client, engine):
    _publish(client)
    _publish(client, "admin_b")
    account = _platform_account(engine)
    with engine.connect() as conn:  # a cadeia também traz a igreja da semente 0005
        churches = conn.scalar(text("select count(*) from igrejas"))
    with Session(engine, future=True) as db:
        result = lifecycle.reset_all_tenants(
            db, lifecycle.TenantDeletionActor(account, None))
        db.commit()
    assert result.igrejas_deleted == churches
    with engine.connect() as conn:
        for table in TABLES:
            assert conn.scalar(text(f"select count(*) from {table}")) == 0


def _manual_rollback(engine):
    """Executa o rollback comentado no fim da própria migration."""
    lines = (migrate.MIGRATIONS_DIR / TARGET).read_text(encoding="utf-8").splitlines()
    start = lines.index("-- begin;")
    script = "\n".join(line.removeprefix("-- ") for line in lines[start:])
    raw = engine.raw_connection()
    try:
        raw.driver_connection.autocommit = True
        with raw.cursor() as cursor:
            cursor.execute(script)
    finally:
        raw.invalidate()


def test_manual_rollback_refuses_while_documents_exist(client, engine):
    _publish(client)
    before = _digest(engine)
    with pytest.raises(Exception, match="rollback indisponível"):
        _manual_rollback(engine)
    assert _digest(engine) == before


def test_manual_rollback_on_empty_foundation_removes_only_u1(engine):
    before = _digest_of_accounts(engine)
    _manual_rollback(engine)
    with engine.connect() as conn:
        for table in TABLES:
            assert conn.scalar(text("select to_regclass(:t)"), {"t": table}) is None
    assert _digest_of_accounts(engine) == before


def _digest_of_accounts(engine):
    with engine.connect() as conn:
        return conn.execute(text(
            "select (select count(*) from igrejas), (select count(*) from app_users), "
            "(select count(*) from pessoas)")).one()
