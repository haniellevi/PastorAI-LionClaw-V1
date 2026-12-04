"""CAP55b — migration ``consolidacao_convites`` no estado espelho do CI.

A cadeia do repositório NÃO cria ``consolidacoes_igreja_id_id_key`` (a chave
existe fisicamente em PROD, recibo CAP55b C1). Aqui a chave NÃO é fabricada:
o teste prova que a migration real aborta com erro claro, de forma atômica,
sem objeto parcial e sem linha no ledger. O caminho de sucesso (com a chave
física) é provado fora do CI, nos laboratórios Lab-FIX e Lab-HIST.
"""

from __future__ import annotations

import pathlib

import pytest
from psycopg2 import Error as PsycopgError
from sqlalchemy import create_engine
from sqlalchemy.engine import Engine

from scripts.migrate import strip_outer_transaction
from tests.conftest_rls import rls_database_url  # noqa: F401

_NAME = "20261204_210000_consolidacao_convites.sql"
_MIGRATION = pathlib.Path(__file__).resolve().parents[1] / "migrations" / _NAME
_SCHEMA = "cap55b_convites_migration"

# Estado espelho do CI: app_users COM a chave composta (d1a), consolidacoes SEM.
_CI_MIRROR_SQL = """
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit nobypassrls;
  end if;
end $$;
create table igrejas (id uuid primary key);
create table app_users (
  id uuid primary key,
  igreja_id uuid references igrejas(id) on delete cascade,
  constraint app_users_igreja_id_id_key unique (igreja_id, id)
);
create table pessoas (
  id uuid primary key,
  igreja_id uuid not null references igrejas(id) on delete cascade
);
create table consolidacoes (
  id uuid primary key default gen_random_uuid(),
  igreja_id uuid not null references igrejas(id) on delete cascade,
  pessoa_id uuid not null references pessoas(id) on delete cascade,
  responsavel_id uuid references app_users(id) on delete set null
);
create table schema_migrations (name text primary key);
create function current_igreja_id() returns uuid language sql stable as
  $$ select nullif(current_setting('app.tenant_igreja_id', true), '')::uuid $$;
"""


def _sql_for_schema() -> str:
    return strip_outer_transaction(_MIGRATION.read_text(encoding="utf-8")).replace(
        "public.", f"{_SCHEMA}."
    )


@pytest.fixture
def ci_mirror(rls_database_url: str) -> Engine:
    admin = create_engine(rls_database_url, future=True)
    with admin.begin() as connection:
        connection.exec_driver_sql(f"drop schema if exists {_SCHEMA} cascade")
        connection.exec_driver_sql(f"create schema {_SCHEMA}")
    engine = create_engine(
        rls_database_url,
        connect_args={"options": f"-csearch_path={_SCHEMA},public"},
        future=True,
    )
    try:
        with engine.begin() as connection:
            connection.exec_driver_sql(_CI_MIRROR_SQL)
        yield engine
    finally:
        engine.dispose()
        with admin.begin() as connection:
            connection.exec_driver_sql(f"drop schema if exists {_SCHEMA} cascade")
        admin.dispose()


def _apply_like_runner(engine: Engine) -> None:
    """Mesmo contrato do ``scripts/migrate.py``: migration + ledger numa transação."""

    raw = engine.raw_connection()
    try:
        cursor = raw.cursor()
        try:
            cursor.execute(_sql_for_schema())
            cursor.execute(
                f"insert into {_SCHEMA}.schema_migrations (name) values (%s)", (_NAME,)
            )
            raw.commit()
        except BaseException:
            raw.rollback()
            raise
        finally:
            cursor.close()
    finally:
        raw.close()


def _catalog(engine: Engine) -> tuple:
    with engine.connect() as connection:
        return (
            connection.exec_driver_sql(
                "select count(*) from pg_class c join pg_namespace n "
                "on n.oid = c.relnamespace where n.nspname = %s "
                "and c.relname like 'consolidacao_convites%%'",
                (_SCHEMA,),
            ).scalar_one(),
            connection.exec_driver_sql(
                "select count(*) from pg_proc p join pg_namespace n "
                "on n.oid = p.pronamespace where n.nspname = %s "
                "and p.proname = 'fn_consolidacao_convites_transicao'",
                (_SCHEMA,),
            ).scalar_one(),
            connection.exec_driver_sql(
                f"select count(*) from {_SCHEMA}.schema_migrations"
            ).scalar_one(),
            connection.exec_driver_sql(
                "select count(*) from pg_constraint where conrelid = "
                f"'{_SCHEMA}.consolidacoes'::regclass"
            ).scalar_one(),
        )


@pytest.mark.rls_integration
def test_sem_chave_de_consolidacoes_aborta_atomico_sem_ledger(ci_mirror) -> None:
    before = _catalog(ci_mirror)
    with pytest.raises(PsycopgError) as excinfo:
        _apply_like_runner(ci_mirror)
    assert excinfo.value.pgcode == "55000"
    assert "consolidacoes_igreja_id_id_key" in str(excinfo.value)
    after = _catalog(ci_mirror)
    assert after == before
    assert after[:3] == (0, 0, 0)


@pytest.mark.rls_integration
def test_sem_chave_de_app_users_tambem_aborta(ci_mirror) -> None:
    with ci_mirror.begin() as connection:
        connection.exec_driver_sql(
            "alter table app_users drop constraint app_users_igreja_id_id_key"
        )
    with pytest.raises(PsycopgError) as excinfo:
        _apply_like_runner(ci_mirror)
    assert excinfo.value.pgcode == "55000"
    assert _catalog(ci_mirror)[:3] == (0, 0, 0)


@pytest.mark.rls_integration
def test_chave_com_definicao_diferente_nao_satisfaz_a_precondicao(ci_mirror) -> None:
    # Homônima com colunas em outra ordem não é a chave física exigida.
    with ci_mirror.begin() as connection:
        connection.exec_driver_sql(
            "alter table consolidacoes add constraint "
            "consolidacoes_igreja_id_id_key unique (id, igreja_id)"
        )
    with pytest.raises(PsycopgError) as excinfo:
        _apply_like_runner(ci_mirror)
    assert excinfo.value.pgcode == "55000"
    assert _catalog(ci_mirror)[:3] == (0, 0, 0)


def test_migration_e_executavel_pelo_runner_oficial() -> None:
    # Sem controle de transação no meio; begin/commit externos são removidos.
    stripped = strip_outer_transaction(_MIGRATION.read_text(encoding="utf-8"))
    assert "drop table" not in "\n".join(
        line for line in stripped.splitlines() if not line.lstrip().startswith("--")
    ).lower()
