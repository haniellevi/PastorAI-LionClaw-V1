"""Provas PostgreSQL 17 de Responsabilidades (CAP07a) sobre a cadeia publicada.

Cada parâmetro cria um BANCO descartável próprio no cluster de
``rls_database_url`` (guard D5.1 do ``conftest_rls``), aplica a cadeia ativa de
``backend/migrations`` com o aplicador real ``scripts/migrate.py`` (um arquivo
por vez, transação + ledger) e só depois a migration-alvo
``20261021_100000_responsabilidades_setor.sql``:

* ``fresh``: alvo aplicado logo após a cadeia, sem cadastro;
* ``upgrade``: cadastro fictício anterior ao alvo, preservado byte a byte.

O preâmbulo reproduz só o que o Supabase fornece antes da cadeia (papéis
``anon``/``authenticated`` NOBYPASSRLS, ``service_role`` BYPASSRLS, default
privileges do histórico e o ledger). Dados e igrejas são fictícios.

Identidade: ``get_current_user`` roda pelo caminho real (resolução do
``app_user`` com ``set_tenant_context`` → ``mark_tenant_scoped`` → GUC + papel
``authenticated``); só o verificador de token do Clerk é um dublê que devolve o
``sub`` informado. A autenticação no IdP real NÃO é testada aqui (NOT_TESTED).
"""

from __future__ import annotations

import os
import threading
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date, timedelta

import psycopg2.errors
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.engine import Engine, make_url
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session, sessionmaker

import app.db.session  # noqa: F401 - registra o listener after_begin do seam de tenant
from app.db.session import get_db
from app.services.clerk import ClerkIdentity, get_clerk_client
from scripts import migrate
from tests.conftest_rls import rls_database_url  # noqa: F401

pytestmark = pytest.mark.rls_integration

TARGET = "20261021_100000_responsabilidades_setor.sql"
HOJE = date(2026, 12, 4)

CHURCH_A = uuid.UUID("aaaa0700-0000-0000-0000-000000000001")
CHURCH_B = uuid.UUID("bbbb0700-0000-0000-0000-000000000002")
PESSOA_A1 = uuid.UUID("aaaa0702-0000-0000-0000-000000000001")
PESSOA_A2 = uuid.UUID("aaaa0702-0000-0000-0000-000000000002")
PESSOA_ARQ = uuid.UUID("aaaa0702-0000-0000-0000-000000000003")
PESSOA_B1 = uuid.UUID("bbbb0702-0000-0000-0000-000000000001")

USERS = {
    # nome: (id, igreja, papel)
    "admin_a": (uuid.UUID("aaaa0701-0000-0000-0000-000000000001"), CHURCH_A, "admin"),
    "pastor_a": (uuid.UUID("aaaa0701-0000-0000-0000-000000000002"), CHURCH_A, "pastor"),
    "lider_g12_a": (uuid.UUID("aaaa0701-0000-0000-0000-000000000003"), CHURCH_A, "lider_g12"),
    "lider_consol_a": (uuid.UUID("aaaa0701-0000-0000-0000-000000000004"), CHURCH_A, "lider_consol"),
    "lider_celula_a": (uuid.UUID("aaaa0701-0000-0000-0000-000000000005"), CHURCH_A, "lider_celula"),
    "lider_mult_a": (uuid.UUID("aaaa0701-0000-0000-0000-000000000006"), CHURCH_A, "lider_mult"),
    "membro_a": (uuid.UUID("aaaa0701-0000-0000-0000-000000000007"), CHURCH_A, "membro"),
    "operador_a": (uuid.UUID("aaaa0701-0000-0000-0000-000000000008"), CHURCH_A, "operador"),
    "admin_b": (uuid.UUID("bbbb0701-0000-0000-0000-000000000001"), CHURCH_B, "admin"),
}

_PREAMBLE = """
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then
    create role anon nologin noinherit nobypassrls; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then
    create role authenticated nologin noinherit nobypassrls; end if;
  if not exists (select 1 from pg_roles where rolname='service_role') then
    create role service_role nologin noinherit bypassrls; end if;
  -- Papel de conexão da Data API (PostgREST); sem login, só para o teste negativo T1.
  if not exists (select 1 from pg_roles where rolname='authenticator') then
    create role authenticator nologin noinherit; end if;
end $$;
alter role service_role bypassrls;
grant authenticated to authenticator;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;
create table public.schema_migrations(name text primary key, applied_at timestamptz not null default now());
"""


class _TokenClerk:
    """Dublê do verificador Clerk: o token É o ``sub`` fictício (sem IdP)."""

    def verify_session_token(self, token: str) -> ClerkIdentity:
        return ClerkIdentity(clerk_user_id=token, claims={"sub": token})


def _auth(user: str) -> dict[str, str]:
    return {"Authorization": f"Bearer clerk-cap07a-{user}"}


@contextmanager
def _migration_env(url: str) -> Iterator[None]:
    previous = os.environ.get(migrate.DATABASE_URL_ENV)
    os.environ[migrate.DATABASE_URL_ENV] = url
    try:
        yield
    finally:
        if previous is None:
            os.environ.pop(migrate.DATABASE_URL_ENV, None)
        else:
            os.environ[migrate.DATABASE_URL_ENV] = previous


def _apply(libpq_url: str, name: str) -> None:
    body = (migrate.MIGRATIONS_DIR / name).read_text(encoding="utf-8")
    argv = ["apply", name, "--yes"]
    if any(
        "index concurrently" in line.lower()
        for line in body.splitlines()
        if not line.lstrip().startswith("--")
    ):
        argv.append("--no-transaction")
    with _migration_env(libpq_url):
        assert migrate.main(argv) == 0


@contextmanager
def _disposable_database(rls_url: str, label: str) -> Iterator[tuple[Engine, str]]:
    name = f"cap07a_{label}_{uuid.uuid4().hex[:8]}"
    admin = create_engine(rls_url, isolation_level="AUTOCOMMIT", future=True)
    with admin.connect() as conn:
        conn.exec_driver_sql(f'create database "{name}"')
    url = make_url(rls_url).set(database=name)
    engine = create_engine(url, future=True)
    libpq = url.set(drivername="postgresql").render_as_string(hide_password=False)
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql(_PREAMBLE)
        for file_name in migrate.migration_files():
            if file_name < TARGET:
                _apply(libpq, file_name)
        yield engine, libpq
    finally:
        engine.dispose()
        with admin.connect() as conn:
            conn.exec_driver_sql(f'drop database if exists "{name}" with (force)')
        admin.dispose()


def _seed(engine: Engine) -> None:
    with engine.begin() as conn:
        conn.execute(
            text("insert into igrejas(id, nome) values (:a, 'Igreja Alfa Fictícia'), (:b, 'Igreja Beta Fictícia')"),
            {"a": CHURCH_A, "b": CHURCH_B},
        )
        for key, (uid, church, role) in USERS.items():
            conn.execute(
                text(
                    "insert into app_users(id, igreja_id, clerk_user_id, nome, email, status) "
                    "values (:id, :t, :c, :n, :e, 'ativo')"
                ),
                {"id": uid, "t": church, "c": f"clerk-cap07a-{key}", "n": f"Fictício {key}",
                 "e": f"{key}@example.invalid"},
            )
            conn.execute(
                text("insert into user_roles(igreja_id, user_id, papel) values (:t, :u, :p)"),
                {"t": church, "u": uid, "p": role},
            )
        conn.execute(
            text(
                "insert into pessoas(id, igreja_id, nome, telefone, arquivada_em) values "
                "(:a1, :ta, 'Pessoa Alfa Um', '5500000070001', null),"
                "(:a2, :ta, 'Pessoa Alfa Dois', '5500000070002', null),"
                "(:arq, :ta, 'Pessoa Alfa Arquivada', '5500000070003', now()),"
                "(:b1, :tb, 'Pessoa Beta Um', '5500000070004', null)"
            ),
            {"a1": PESSOA_A1, "a2": PESSOA_A2, "arq": PESSOA_ARQ, "b1": PESSOA_B1,
             "ta": CHURCH_A, "tb": CHURCH_B},
        )


def _digest(engine: Engine) -> dict[str, tuple[str, int]]:
    out = {}
    with engine.connect() as conn:
        for table in ("igrejas", "app_users", "user_roles", "pessoas"):
            out[table] = tuple(conn.execute(text(
                f"select md5(coalesce(string_agg(t::text, '|' order by t::text), '')), count(*) from public.{table} t"
            )).one())
    return out


@pytest.fixture(scope="module", params=["fresh", "upgrade"])
def lab(rls_database_url: str, request) -> Iterator[dict]:  # noqa: F811
    with _disposable_database(rls_database_url, request.param) as (engine, libpq):
        before = None
        if request.param == "upgrade":
            _seed(engine)
            before = _digest(engine)
        _apply(libpq, TARGET)
        if request.param == "fresh":
            with engine.connect() as conn:
                assert conn.scalar(text("select count(*) from responsabilidades_setor")) == 0
            _seed(engine)
        yield {"engine": engine, "libpq": libpq, "mode": request.param, "before": before}


@pytest.fixture(autouse=True)
def _church_today(monkeypatch):
    monkeypatch.setattr("app.services.responsabilidades.hoje_da_igreja", lambda: HOJE)


@pytest.fixture(autouse=True)
def _escrita_aberta_sob_teste(monkeypatch):
    """A escrita nasce fechada (flag OFF); estes testes exercitam o fluxo aberto.

    O teste do estado fechado desliga explicitamente no corpo.
    """
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "responsabilidades_escrita_enabled", True)


@pytest.fixture()
def api(lab) -> Iterator[TestClient]:
    from app.routers.responsabilidades import router

    factory = sessionmaker(bind=lab["engine"], autoflush=False, expire_on_commit=False, future=True)
    application = FastAPI()
    application.include_router(router)

    def _override_db():
        db = factory()
        try:
            yield db
        finally:
            db.close()

    application.dependency_overrides[get_db] = _override_db
    application.dependency_overrides[get_clerk_client] = lambda: _TokenClerk()
    try:
        with TestClient(application) as client:
            yield client
    finally:
        with lab["engine"].begin() as conn:
            # Limpeza do fixture como superusuário de laboratório (não é caminho do app).
            conn.exec_driver_sql("delete from responsabilidades_setor")
            conn.exec_driver_sql("update app_users set status='ativo' where igreja_id is not null")
            for key, (uid, church, role) in USERS.items():
                conn.execute(text(
                    "insert into user_roles(igreja_id, user_id, papel) select :t, :u, :p "
                    "where not exists (select 1 from user_roles where user_id=:u and papel=:p)"
                ), {"t": church, "u": uid, "p": role})


@contextmanager
def _as_tenant(engine: Engine, church: uuid.UUID) -> Iterator[Session]:
    """Sessão no mesmo formato do backend: login de conexão + GUC + papel authenticated."""
    with Session(engine, future=True) as db, db.begin():
        db.execute(
            text("select set_config('app.tenant_igreja_id', :t, true), set_config('role', 'authenticated', true)"),
            {"t": str(church)},
        )
        yield db


def _assign(api: TestClient, user: str = "admin_a", **overrides):
    body = {"pessoa_id": str(PESSOA_A1), "setor": "consolidacao",
            "inicio": HOJE.isoformat(), "fim": None}
    body.update(overrides)
    return api.post("/responsabilidades", json=body, headers=_auth(user))


def _rows(engine: Engine) -> int:
    with engine.connect() as conn:
        return conn.scalar(text("select count(*) from responsabilidades_setor"))


# --------------------------------------------------------------------------
# Migration: ledger, catálogo, atomicidade
# --------------------------------------------------------------------------
def test_migration_ledger_catalog_and_preserved_data(lab):
    engine = lab["engine"]
    with engine.connect() as conn:
        names = conn.execute(text("select name from schema_migrations")).scalars().all()
        assert names.count(TARGET) == 1
        assert sorted(names) == sorted(f for f in migrate.migration_files() if f <= TARGET)
        owner, rls, force = conn.execute(text(
            "select pg_get_userbyid(relowner), relrowsecurity, relforcerowsecurity "
            "from pg_class where oid='public.responsabilidades_setor'::regclass"
        )).one()
        assert (rls, force) == (True, True)
        assert owner == conn.scalar(text("select current_user"))
        assert conn.execute(text(
            "select roles::text, cmd from pg_policies where tablename='responsabilidades_setor'"
        )).all() == [("{authenticated}", "ALL")]
        privileges = {
            (role, priv): conn.scalar(text(
                "select has_table_privilege(:r, 'public.responsabilidades_setor', :p)"
            ), {"r": role, "p": priv})
            for role in ("anon", "authenticated", "service_role")
            for priv in ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE")
        }
        assert {k for k, v in privileges.items() if v} == {("authenticated", "SELECT")}
        columns = dict(conn.execute(text(
            "select privilege_type, string_agg(column_name, ',' order by column_name) "
            "from information_schema.column_privileges where table_name='responsabilidades_setor' "
            "and grantee='authenticated' and privilege_type in ('INSERT','UPDATE') group by 1"
        )).all())
        assert columns == {
            "INSERT": "atribuida_por,fim,igreja_id,inicio,pessoa_id,setor",
            "UPDATE": "encerrada_em,encerrada_por,fim",
        }
        for role in ("anon", "authenticated", "service_role"):
            assert conn.scalar(text(
                "select has_function_privilege(:r, 'public.responsabilidade_preservar_historico()', 'EXECUTE')"
            ), {"r": role}) is False
        assert conn.scalar(text("select count(*) from pg_extension where extname='btree_gist'")) == 1
    if lab["mode"] == "upgrade":
        after = _digest(engine)
        assert after == lab["before"], "cadastro anterior à migration foi alterado"


def test_second_apply_is_refused_by_the_ledger(lab):
    with pytest.raises(SystemExit) as refused:
        _apply(lab["libpq"], TARGET)
    assert "já está registrada" in str(refused.value)
    with lab["engine"].connect() as conn:
        assert conn.scalar(text("select count(*) from schema_migrations where name=:n"), {"n": TARGET}) == 1


def test_failed_apply_rolls_back_table_extension_and_ledger(rls_database_url):  # noqa: F811
    with _disposable_database(rls_database_url, "atom") as (engine, libpq):
        with engine.begin() as conn:
            conn.exec_driver_sql(
                "create function public.responsabilidade_preservar_historico() returns trigger "
                "language plpgsql as $$ begin return new; end $$"
            )
        with pytest.raises(psycopg2.errors.DuplicateFunction):
            _apply(libpq, TARGET)
        with engine.connect() as conn:
            assert conn.scalar(text("select to_regclass('public.responsabilidades_setor')")) is None
            assert conn.scalar(text("select count(*) from pg_extension where extname='btree_gist'")) == 0
            assert conn.scalar(text("select count(*) from schema_migrations where name=:n"), {"n": TARGET}) == 0
        with engine.begin() as conn:
            conn.exec_driver_sql("drop function public.responsabilidade_preservar_historico()")
        _apply(libpq, TARGET)
        with engine.connect() as conn:
            assert conn.scalar(text("select to_regclass('public.responsabilidades_setor')")) is not None


# --------------------------------------------------------------------------
# API pelo caminho real de get_current_user
# --------------------------------------------------------------------------
def test_admin_ordinary_flow_matches_ui_contract(api, lab):
    assert api.get("/responsabilidades", headers=_auth("admin_a")).json() == []

    created = _assign(api, fim=(HOJE + timedelta(days=30)).isoformat())
    assert created.status_code == 201, created.text
    row = created.json()
    assert {"id", "pessoa_id", "setor", "inicio", "fim", "encerrada_em"} <= set(row)
    assert row["pessoa_id"] == str(PESSOA_A1) and row["setor"] == "consolidacao"
    assert row["atribuida_por"] == str(USERS["admin_a"][0])
    assert row["encerrada_em"] is None

    # Mesmo setor e período, mesma ou outra Pessoa: um responsável por vez.
    assert _assign(api).status_code == 409
    assert _assign(api, pessoa_id=str(PESSOA_A2)).status_code == 409
    # Outro setor no mesmo período é permitido.
    assert _assign(api, pessoa_id=str(PESSOA_A2), setor="agenda").status_code == 201
    # Período seguinte ([inicio, fim) — fim é o primeiro dia livre).
    assert _assign(api, pessoa_id=str(PESSOA_A2), inicio=(HOJE + timedelta(days=30)).isoformat()).status_code == 201

    listed = api.get("/responsabilidades", params={"limit": 26, "offset": 0}, headers=_auth("admin_a"))
    assert listed.status_code == 200 and len(listed.json()) == 3
    assert [r["setor"] for r in listed.json()] == ["agenda", "consolidacao", "consolidacao"]
    page = api.get("/responsabilidades", params={"limit": 1, "offset": 1}, headers=_auth("admin_a")).json()
    assert len(page) == 1 and page[0]["setor"] == "consolidacao"
    only = api.get("/responsabilidades", params={"setor": "agenda"}, headers=_auth("admin_a")).json()
    assert [r["setor"] for r in only] == ["agenda"]
    at = api.get("/responsabilidades", params={"em": (HOJE + timedelta(days=30)).isoformat(),
                                               "setor": "consolidacao"}, headers=_auth("admin_a")).json()
    assert [r["pessoa_id"] for r in at] == [str(PESSOA_A2)]


def test_closed_write_keeps_real_reads_and_writes_nothing(api, lab, monkeypatch):
    from app.config import get_settings

    existing = _assign(api, fim=(HOJE + timedelta(days=30)).isoformat())
    assert existing.status_code == 201, existing.text
    monkeypatch.setattr(get_settings(), "responsabilidades_escrita_enabled", False)

    caps = api.get("/responsabilidades/capacidades", headers=_auth("admin_a"))
    assert caps.status_code == 200
    assert caps.json() == {"escrita_habilitada": False, "retificacao_disponivel": False}
    # Leitura legítima continua mostrando o dado real, sem inventar nada.
    listed = api.get("/responsabilidades", headers=_auth("admin_a"))
    assert [r["id"] for r in listed.json()] == [existing.json()["id"]]

    assert _assign(api, setor="agenda").status_code == 503
    assert _assign(api, user="pastor_a", setor="agenda").status_code == 503
    closing = api.post(f"/responsabilidades/{existing.json()['id']}/encerrar",
                       json={"fim": (HOJE + timedelta(days=1)).isoformat()}, headers=_auth("admin_a"))
    assert closing.status_code == 503
    with lab["engine"].connect() as conn:
        row = conn.execute(text("select fim, encerrada_em from responsabilidades_setor")).one()
    assert _rows(lab["engine"]) == 1
    assert row.fim == HOJE + timedelta(days=30) and row.encerrada_em is None
    # Outros papéis continuam 403, inclusive nas capacidades.
    assert api.get("/responsabilidades/capacidades", headers=_auth("lider_g12_a")).status_code == 403

    # Reabrir a capacidade devolve o fluxo ordinário sem perda do histórico.
    monkeypatch.setattr(get_settings(), "responsabilidades_escrita_enabled", True)
    assert api.get("/responsabilidades/capacidades", headers=_auth("admin_a")).json()["escrita_habilitada"] is True
    assert _assign(api, setor="agenda").status_code == 201
    assert _rows(lab["engine"]) == 2


def test_pastor_has_the_same_access_as_admin(api):
    created = _assign(api, user="pastor_a")
    assert created.status_code == 201, created.text
    assert len(api.get("/responsabilidades", headers=_auth("pastor_a")).json()) == 1
    closed = api.post(f"/responsabilidades/{created.json()['id']}/encerrar",
                      json={"fim": (HOJE + timedelta(days=1)).isoformat()}, headers=_auth("pastor_a"))
    assert closed.status_code == 200, closed.text
    assert closed.json()["encerrada_por"] == str(USERS["pastor_a"][0])


@pytest.mark.parametrize(
    "user", ["lider_g12_a", "lider_consol_a", "lider_celula_a", "lider_mult_a", "membro_a", "operador_a"]
)
def test_other_roles_are_forbidden_on_the_three_routes(api, lab, user):
    existing = _assign(api).json()["id"]
    assert api.get("/responsabilidades", headers=_auth(user)).status_code == 403
    assert _assign(api, user=user, setor="agenda").status_code == 403
    assert api.post(f"/responsabilidades/{existing}/encerrar",
                    json={"fim": (HOJE + timedelta(days=2)).isoformat()}, headers=_auth(user)).status_code == 403
    assert _rows(lab["engine"]) == 1


def test_revoked_user_and_removed_role_lose_access_on_next_request(api, lab):
    assert api.get("/responsabilidades", headers=_auth("pastor_a")).status_code == 200
    with lab["engine"].begin() as conn:
        conn.execute(text("delete from user_roles where user_id=:u"), {"u": USERS["pastor_a"][0]})
    assert api.get("/responsabilidades", headers=_auth("pastor_a")).status_code == 403
    assert _assign(api, user="pastor_a").status_code == 403

    with lab["engine"].begin() as conn:
        conn.execute(text("update app_users set status='revogado' where id=:u"), {"u": USERS["admin_a"][0]})
    assert api.get("/responsabilidades", headers=_auth("admin_a")).status_code == 403
    assert _assign(api).status_code == 403
    assert _rows(lab["engine"]) == 0


def test_unknown_token_subject_is_not_linked(api):
    response = api.get("/responsabilidades", headers={"Authorization": "Bearer clerk-cap07a-inexistente"})
    assert response.status_code == 403
    assert api.get("/responsabilidades").status_code == 401


@pytest.mark.parametrize(
    "overrides, expected",
    [
        ({"fim": HOJE.isoformat()}, 422),
        ({"fim": (HOJE - timedelta(days=1)).isoformat()}, 422),
        ({"pessoa_id": str(PESSOA_ARQ)}, 404),
        ({"pessoa_id": str(PESSOA_B1)}, 404),
        ({"pessoa_id": str(uuid.UUID(int=7))}, 404),
        ({"setor": "qualquer"}, 422),
    ],
)
def test_invalid_assignments_write_nothing(api, lab, overrides, expected):
    assert _assign(api, **overrides).status_code == expected
    assert _rows(lab["engine"]) == 0


def test_closing_rules_and_idempotent_receipt(api):
    future = _assign(api, inicio=(HOJE + timedelta(days=5)).isoformat(),
                     fim=(HOJE + timedelta(days=20)).isoformat()).json()
    rid = future["id"]
    url = f"/responsabilidades/{rid}/encerrar"
    headers = _auth("admin_a")
    assert api.post(url, json={"fim": (HOJE - timedelta(days=1)).isoformat()}, headers=headers).status_code == 422
    assert api.post(url, json={"fim": (HOJE + timedelta(days=5)).isoformat()}, headers=headers).status_code == 422
    assert api.post(url, json={"fim": (HOJE + timedelta(days=21)).isoformat()}, headers=headers).status_code == 422

    closed = api.post(url, json={"fim": (HOJE + timedelta(days=10)).isoformat()}, headers=headers)
    assert closed.status_code == 200, closed.text
    receipt = closed.json()
    assert receipt["fim"] == (HOJE + timedelta(days=10)).isoformat()
    assert receipt["encerrada_por"] == str(USERS["admin_a"][0]) and receipt["encerrada_em"]

    again = api.post(url, json={"fim": (HOJE + timedelta(days=10)).isoformat()}, headers=headers)
    assert again.status_code == 200 and again.json() == receipt
    assert api.post(url, json={"fim": (HOJE + timedelta(days=9)).isoformat()}, headers=headers).status_code == 409
    assert api.post(f"/responsabilidades/{uuid.uuid4()}/encerrar",
                    json={"fim": (HOJE + timedelta(days=1)).isoformat()}, headers=headers).status_code == 404

    # Encerrar libera o setor a partir do novo fim.
    assert _assign(api, pessoa_id=str(PESSOA_A2), inicio=(HOJE + timedelta(days=10)).isoformat()).status_code == 201

    # Vigência iniciada no passado: só a regra do dia civil (America/Sao_Paulo) barra o retroativo.
    past = _assign(api, setor="agenda", inicio=(HOJE - timedelta(days=10)).isoformat()).json()["id"]
    past_url = f"/responsabilidades/{past}/encerrar"
    assert api.post(past_url, json={"fim": (HOJE - timedelta(days=1)).isoformat()}, headers=headers).status_code == 422
    today = api.post(past_url, json={"fim": HOJE.isoformat()}, headers=headers)
    assert today.status_code == 200 and today.json()["fim"] == HOJE.isoformat()


def test_tenant_isolation_between_churches(api, lab):
    rid = _assign(api).json()["id"]
    assert _assign(api, user="admin_b", pessoa_id=str(PESSOA_B1)).status_code == 201

    b_view = api.get("/responsabilidades", headers=_auth("admin_b")).json()
    assert [r["pessoa_id"] for r in b_view] == [str(PESSOA_B1)]
    assert api.post(f"/responsabilidades/{rid}/encerrar",
                    json={"fim": (HOJE + timedelta(days=1)).isoformat()}, headers=_auth("admin_b")).status_code == 404
    # B não usa Pessoa de A.
    assert _assign(api, user="admin_b", pessoa_id=str(PESSOA_A2), setor="agenda").status_code == 404

    engine = lab["engine"]
    with _as_tenant(engine, CHURCH_B) as db:
        assert db.execute(text("select count(*) from responsabilidades_setor where igreja_id=:a"),
                          {"a": CHURCH_A}).scalar_one() == 0
        assert db.execute(text("update responsabilidades_setor set fim=:f where id=:id"),
                          {"f": HOJE + timedelta(days=3), "id": rid}).rowcount == 0
    with pytest.raises(DBAPIError) as denied:
        with _as_tenant(engine, CHURCH_B) as db:
            db.execute(text(
                "insert into responsabilidades_setor(igreja_id, pessoa_id, setor, inicio, atribuida_por) "
                "values (:a, :p, 'agenda', :i, :u)"
            ), {"a": CHURCH_A, "p": PESSOA_A2, "i": HOJE, "u": USERS["admin_b"][0]})
    assert denied.value.orig.pgcode == "42501"


# --------------------------------------------------------------------------
# Integridade temporal e histórico (SQL direto pelo papel do backend)
# --------------------------------------------------------------------------
def test_history_only_admits_a_single_closing(api, lab):
    rid = _assign(api, fim=(HOJE + timedelta(days=10)).isoformat()).json()["id"]
    engine = lab["engine"]
    for statement, code in [
        ("update responsabilidades_setor set pessoa_id=:p where id=:id", "42501"),
        ("update responsabilidades_setor set fim=fim + 5 where id=:id", "23514"),
        ("delete from responsabilidades_setor where id=:id", "42501"),
    ]:
        with pytest.raises(DBAPIError) as rejected:
            with _as_tenant(engine, CHURCH_A) as db:
                db.execute(text(statement), {"id": rid, "p": PESSOA_A2})
        assert rejected.value.orig.pgcode == code, statement

    assert api.post(f"/responsabilidades/{rid}/encerrar", json={"fim": (HOJE + timedelta(days=4)).isoformat()},
                    headers=_auth("admin_a")).status_code == 200
    with pytest.raises(DBAPIError) as second:
        with _as_tenant(engine, CHURCH_A) as db:
            db.execute(text(
                "update responsabilidades_setor set fim=:f, encerrada_por=:u, encerrada_em=clock_timestamp() where id=:id"
            ), {"f": HOJE + timedelta(days=3), "u": USERS["admin_a"][0], "id": rid})
    assert second.value.orig.pgcode == "23514"
    with pytest.raises(DBAPIError) as invalid:
        with _as_tenant(engine, CHURCH_A) as db:
            db.execute(text(
                "insert into responsabilidades_setor(igreja_id, pessoa_id, setor, inicio, fim, atribuida_por) "
                "values (:t, :p, 'agenda', :i, :i, :u)"
            ), {"t": CHURCH_A, "p": PESSOA_A2, "i": HOJE, "u": USERS["admin_a"][0]})
    assert invalid.value.orig.pgcode == "23514"


def test_schema_has_no_rectification_so_a_wrong_entry_keeps_its_period(api, lab):
    """Caracteriza o limite físico do schema 20261021 (sem DDL nova).

    Um lançamento errado não pode ser anulado: ocupa o período para sempre e
    bloqueia o lançamento legítimo. Quando a retificação aprovada existir, este
    teste deve mudar junto com a estrutura complementar.
    """
    past = {"inicio": (HOJE - timedelta(days=30)).isoformat(), "fim": (HOJE - timedelta(days=10)).isoformat()}
    wrong = _assign(api, setor="agenda", **past)
    assert wrong.status_code == 201, wrong.text
    # O lançamento legítimo (outra Pessoa, mesmo setor e período) fica bloqueado.
    assert _assign(api, pessoa_id=str(PESSOA_A2), setor="agenda", **past).status_code == 409
    # Encerrar retroativamente é recusado; nenhuma rota anula ou corrige.
    assert api.post(f"/responsabilidades/{wrong.json()['id']}/encerrar",
                    json={"fim": (HOJE - timedelta(days=20)).isoformat()},
                    headers=_auth("admin_a")).status_code == 422
    assert api.post(f"/responsabilidades/{wrong.json()['id']}/retificar", json={},
                    headers=_auth("admin_a")).status_code in (404, 405)
    # Lançamento errado vigente: o menor encerramento possível ainda ocupa o 1º dia.
    current = _assign(api, setor="consolidacao")
    assert api.post(f"/responsabilidades/{current.json()['id']}/encerrar",
                    json={"fim": (HOJE + timedelta(days=1)).isoformat()}, headers=_auth("admin_a")).status_code == 200
    assert _assign(api, pessoa_id=str(PESSOA_A2), setor="consolidacao").status_code == 409
    # Não há onde registrar anulação, motivo ou autor da retificação.
    with lab["engine"].connect() as conn:
        columns = set(conn.scalars(text(
            "select column_name from information_schema.columns where table_name='responsabilidades_setor'")))
    assert not columns & {"anulada_em", "anulada_por", "motivo", "retificada_por", "retifica_id"}
    assert _rows(lab["engine"]) == 2


def test_concurrent_overlapping_assignments_admit_only_one(lab):
    engine = lab["engine"]
    insert = text(
        "insert into responsabilidades_setor(igreja_id, pessoa_id, setor, inicio, atribuida_por) "
        "values (:t, :p, 'universidade_vida', :i, :u)"
    )
    params = {"t": CHURCH_A, "i": HOJE, "u": USERS["admin_a"][0]}
    results: dict[str, object] = {}
    started = threading.Event()

    def second_writer():
        try:
            with _as_tenant(engine, CHURCH_A) as db:
                db.execute(text("set local lock_timeout = '10s'"))
                started.set()
                db.execute(insert, {**params, "p": PESSOA_A2})
            results["second"] = "committed"
        except DBAPIError as exc:  # esperado: exclusão GiST após o commit do primeiro
            results["second"] = exc.orig.pgcode

    try:
        with _as_tenant(engine, CHURCH_A) as first:
            first.execute(insert, {**params, "p": PESSOA_A1})
            worker = threading.Thread(target=second_writer)
            worker.start()
            assert started.wait(5)
            worker.join(0.5)
            assert worker.is_alive(), "o segundo escritor deveria aguardar o primeiro"
        worker.join(15)
        assert results["second"] == "23P01"
        assert _rows(engine) == 1
    finally:
        with engine.begin() as conn:
            conn.exec_driver_sql("delete from responsabilidades_setor")


# --------------------------------------------------------------------------
# Papéis fora do backend (Data API e papéis sem grant)
# --------------------------------------------------------------------------
def test_data_api_login_sees_and_writes_nothing_even_with_valid_tenant(api, lab):
    """T1: login ``authenticator`` → ``authenticated`` com GUC válido não acessa a tabela."""
    _assign(api)
    with lab["engine"].connect() as conn:
        with conn.begin():
            conn.exec_driver_sql("set local session authorization authenticator")
            conn.execute(text("select set_config('app.tenant_igreja_id', :t, true)"), {"t": str(CHURCH_A)})
            conn.exec_driver_sql("set local role authenticated")
            assert conn.scalar(text("select session_user")) == "authenticator"
            assert conn.scalar(text("select count(*) from responsabilidades_setor")) == 0
        with pytest.raises(DBAPIError) as denied:
            with conn.begin():
                conn.exec_driver_sql("set local session authorization authenticator")
                conn.execute(text("select set_config('app.tenant_igreja_id', :t, true)"), {"t": str(CHURCH_A)})
                conn.exec_driver_sql("set local role authenticated")
                conn.execute(text(
                    "insert into responsabilidades_setor(igreja_id, pessoa_id, setor, inicio, atribuida_por) "
                    "values (:t, :p, 'agenda', :i, :u)"
                ), {"t": CHURCH_A, "p": PESSOA_A2, "i": HOJE, "u": USERS["admin_a"][0]})
        assert denied.value.orig.pgcode == "42501"
    assert _rows(lab["engine"]) == 1


@pytest.mark.parametrize("role", ["anon", "service_role"])
@pytest.mark.parametrize("statement", [
    "select count(*) from responsabilidades_setor",
    "insert into responsabilidades_setor(igreja_id, pessoa_id, setor, inicio, atribuida_por) "
    "values ('aaaa0700-0000-0000-0000-000000000001', 'aaaa0702-0000-0000-0000-000000000001', 'agenda', "
    "'2026-12-04', 'aaaa0701-0000-0000-0000-000000000001')",
    "update responsabilidades_setor set fim = '2026-12-31'",
    "delete from responsabilidades_setor",
])
def test_roles_without_grant_get_privilege_errors(lab, role, statement):
    with pytest.raises(DBAPIError) as denied:
        with lab["engine"].begin() as conn:
            conn.exec_driver_sql(f"set local role {role}")
            conn.exec_driver_sql(statement)
    assert denied.value.orig.pgcode == "42501"


# --------------------------------------------------------------------------
# Continuidade: exclusão de igreja (fixture sintética)
# --------------------------------------------------------------------------
def test_tenant_deletion_with_platform_admin_author_finishes_without_fk_error(api, lab):
    from app.services.tenant_deletion import TenantDeletionActor, delete_tenant_locally

    engine = lab["engine"]
    church_c = uuid.uuid4()
    master = uuid.uuid4()
    pessoa_c = uuid.uuid4()
    with engine.begin() as conn:
        conn.execute(text("insert into igrejas(id, nome) values (:c, 'Igreja Gama Fictícia')"), {"c": church_c})
        conn.execute(text(
            "insert into app_users(id, igreja_id, clerk_user_id, nome, email, status) "
            "values (:u, :c, :k, 'Master Fictício', :e, 'ativo')"
        ), {"u": master, "c": church_c, "k": f"clerk-cap07a-master-{master.hex[:6]}",
            "e": f"master-{master.hex[:6]}@example.invalid"})
        conn.execute(text("insert into user_roles(igreja_id, user_id, papel) values (:c, :u, 'admin')"),
                     {"c": church_c, "u": master})
        conn.execute(text("insert into platform_admins(app_user_id, email) values (:u, :e)"),
                     {"u": master, "e": f"master-{master.hex[:6]}@example.invalid"})
        conn.execute(text(
            "insert into pessoas(id, igreja_id, nome, telefone) values (:p, :c, 'Pessoa Gama', '5500000070099')"
        ), {"p": pessoa_c, "c": church_c})
        # Autor = admin de plataforma preservado; uma responsabilidade aberta e uma encerrada.
        conn.execute(text(
            "insert into responsabilidades_setor(igreja_id, pessoa_id, setor, inicio, fim, atribuida_por) values "
            "(:c, :p, 'agenda', :i, null, :u), (:c, :p, 'consolidacao', :i, :f, :u)"
        ), {"c": church_c, "p": pessoa_c, "i": HOJE, "f": HOJE + timedelta(days=9), "u": master})
        conn.execute(text(
            "update responsabilidades_setor set fim=:f, encerrada_por=:u, encerrada_em=clock_timestamp() "
            "where igreja_id=:c and setor='consolidacao'"
        ), {"c": church_c, "u": master, "f": HOJE + timedelta(days=5)})
    kept = _assign(api).json()["id"]

    session = Session(engine, future=True)
    try:
        result = delete_tenant_locally(session, church_c, TenantDeletionActor(master, "master@example.invalid"))
        session.commit()
    finally:
        session.close()

    assert result.deleted_now is True
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from igrejas where id=:c"), {"c": church_c}) == 0
        assert conn.scalar(text("select count(*) from responsabilidades_setor where igreja_id=:c"),
                           {"c": church_c}) == 0
        assert conn.scalar(text("select igreja_id from app_users where id=:u"), {"u": master}) is None
        assert conn.execute(text("select id from responsabilidades_setor")).scalars().all() == [uuid.UUID(kept)]
    assert len(api.get("/responsabilidades", headers=_auth("admin_a")).json()) == 1
