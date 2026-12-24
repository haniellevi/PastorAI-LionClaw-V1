"""Provas PostgreSQL 17 da retificação auditada de Responsabilidades (CAP07a R4).

Cadeia sintética em banco descartável: histórico do repositório, depois a
migration histórica ``20261021_100000`` (byte a byte) e só então o complemento
``20261204_120000``, cada um sozinho pelo aplicador real (transação + ledger).
Dados, igrejas e identidades são fictícios; sem rede e sem IdP real.
"""

from __future__ import annotations

import threading
import time
import uuid
from collections.abc import Iterator
from datetime import timedelta

import psycopg2
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.engine import Engine
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session, sessionmaker

from app.db.session import get_db
from app.services.clerk import get_clerk_client
from scripts import migrate
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_cap07a_responsabilidades_pg17 import (
    CHURCH_A,
    CHURCH_B,
    COMPLEMENT,
    HOJE,
    PESSOA_A1,
    PESSOA_A2,
    PESSOA_B1,
    TARGET,
    USERS,
    _apply,
    _apply_between,
    _as_tenant,
    _auth,
    _disposable_database,
    _seed,
    _TokenClerk,
)

pytestmark = pytest.mark.rls_integration

OLD_EXCL = "responsabilidades_setor_igreja_id_setor_daterange_excl"
NEW_EXCL = "responsabilidades_setor_vigencia_excl"
MOTIVO = "Lançamento feito na Pessoa errada"


def _old_rows_digest(engine: Engine) -> tuple[str, int]:
    cols = "id,igreja_id,pessoa_id,setor,inicio,fim,atribuida_por,criada_em,encerrada_por,encerrada_em"
    with engine.connect() as conn:
        return tuple(conn.execute(text(
            f"select md5(coalesce(string_agg(row({cols})::text, '|' order by id), '')), count(*) "
            "from responsabilidades_setor"
        )).one())


def _insert_raw(engine: Engine, **values) -> uuid.UUID:
    row = {"t": CHURCH_A, "p": PESSOA_A1, "s": "agenda", "i": HOJE, "f": None,
           "u": USERS["admin_a"][0], "r": None} | values
    cols, vals = "igreja_id,pessoa_id,setor,inicio,fim,atribuida_por", ":t,:p,:s,:i,:f,:u"
    if row["r"] is not None:  # coluna só existe depois do complemento
        cols, vals = cols + ",retifica_id", vals + ",:r"
    with _as_tenant(engine, row["t"]) as db:
        return db.execute(text(
            f"insert into responsabilidades_setor({cols}) values ({vals}) returning id"
        ), row).scalar_one()


@pytest.fixture(scope="module", params=["fresh", "upgrade"])
def lab(rls_database_url: str, request) -> Iterator[dict]:  # noqa: F811
    with _disposable_database(rls_database_url, f"r4{request.param}") as (engine, libpq):
        _seed(engine)
        _apply(libpq, TARGET)
        before = None
        if request.param == "upgrade":
            # Cadastro do período R1 (antes do complemento): aberto e encerrado.
            _insert_raw(engine, s="conhecimento_oficial", i=HOJE - timedelta(days=60))
            rid = _insert_raw(engine, s="atendimento", i=HOJE - timedelta(days=60), f=HOJE + timedelta(days=30))
            with _as_tenant(engine, CHURCH_A) as db:
                db.execute(text(
                    "update responsabilidades_setor set fim=:f, encerrada_por=:u, encerrada_em=clock_timestamp() "
                    "where id=:id"
                ), {"f": HOJE + timedelta(days=1), "u": USERS["admin_a"][0], "id": rid})
            before = _old_rows_digest(engine)
        _apply_between(libpq)
        started = time.monotonic()
        _apply(libpq, COMPLEMENT)
        yield {"engine": engine, "libpq": libpq, "mode": request.param, "before": before,
               "apply_seconds": time.monotonic() - started}


@pytest.fixture(autouse=True)
def _church_today(monkeypatch):
    monkeypatch.setattr("app.services.responsabilidades.hoje_da_igreja", lambda: HOJE)


@pytest.fixture(autouse=True)
def _escrita_aberta_sob_teste(monkeypatch):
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
    snapshot = _ids(lab["engine"])
    try:
        with TestClient(application) as client:
            yield client
    finally:
        with lab["engine"].begin() as conn:
            # Limpeza do laboratório como superusuário (não é caminho do app): só o que o teste criou.
            conn.execute(text("delete from responsabilidades_setor where not (id = any(:keep))"),
                         {"keep": list(snapshot)})


def _ids(engine: Engine) -> set[uuid.UUID]:
    with engine.connect() as conn:
        return set(conn.scalars(text("select id from responsabilidades_setor")))


def _assign(api: TestClient, user: str = "admin_a", **overrides):
    body = {"pessoa_id": str(PESSOA_A1), "setor": "agenda",
            "inicio": (HOJE - timedelta(days=30)).isoformat(), "fim": (HOJE - timedelta(days=10)).isoformat()}
    body.update(overrides)
    return api.post("/responsabilidades", json=body, headers=_auth(user))


def _retificar(api: TestClient, rid: str, user: str = "admin_a", **body):
    payload = {"motivo": MOTIVO} | body
    return api.post(f"/responsabilidades/{rid}/retificar", json=payload, headers=_auth(user))


def _row(engine: Engine, rid) -> dict:
    with engine.connect() as conn:
        return dict(conn.execute(text("select * from responsabilidades_setor where id=:id"),
                                 {"id": rid}).mappings().one())


# --------------------------------------------------------------------------
# Cadeia: ledger, catálogo, preservação, repetição, atomicidade, lock
# --------------------------------------------------------------------------
def test_chain_ledger_catalog_and_preserved_rows(lab):
    engine = lab["engine"]
    if lab["mode"] == "upgrade":
        assert _old_rows_digest(engine) == lab["before"], "linhas anteriores ao complemento mudaram"
    with engine.connect() as conn:
        names = conn.execute(text("select name from schema_migrations")).scalars().all()
        assert names.count(TARGET) == 1 and names.count(COMPLEMENT) == 1
        assert sorted(names) == sorted(f for f in migrate.migration_files() if f <= COMPLEMENT)
        assert conn.scalar(text("show server_version_num")) >= "150000"
        cons = dict(conn.execute(text(
            "select conname, pg_get_constraintdef(oid) from pg_constraint "
            "where conrelid='public.responsabilidades_setor'::regclass"
        )).all())
        assert OLD_EXCL not in cons
        assert cons[NEW_EXCL].startswith("EXCLUDE USING gist")
        assert "WHERE ((anulada_em IS NULL))" in cons[NEW_EXCL]
        fk = cons["responsabilidades_setor_retifica_fkey"]
        assert "REFERENCES responsabilidades_setor(igreja_id, id) ON DELETE SET NULL (retifica_id)" in fk
        assert "REFERENCES app_users(igreja_id, id)" in cons["responsabilidades_setor_anulada_por_fkey"]
        assert "char_length(anulacao_motivo)" in cons["responsabilidades_setor_anulacao_completa"]
        assert conn.scalar(text(
            "select indexdef from pg_indexes where indexname='responsabilidades_setor_retifica_unica'"
        )).endswith("WHERE (retifica_id IS NOT NULL)")
        owner, rls, force = conn.execute(text(
            "select pg_get_userbyid(relowner), relrowsecurity, relforcerowsecurity "
            "from pg_class where oid='public.responsabilidades_setor'::regclass"
        )).one()
        assert (rls, force) == (True, True)
        assert conn.execute(text(
            "select policyname, roles::text, cmd from pg_policies where tablename='responsabilidades_setor'"
        )).all() == [("tenant_isolation", "{authenticated}", "ALL")]
        for fn in ("responsabilidade_preservar_historico", "responsabilidade_validar_insercao"):
            config, fowner = conn.execute(text(
                "select proconfig::text, pg_get_userbyid(proowner) from pg_proc where proname=:f"
            ), {"f": fn}).one()
            assert config == "{\"search_path=pg_catalog, public\"}" and fowner == owner
            for role in ("anon", "authenticated", "service_role"):
                assert conn.scalar(text("select has_function_privilege(:r, :f, 'EXECUTE')"),
                                   {"r": role, "f": f"public.{fn}()"}) is False
        triggers = conn.execute(text(
            "select tgname from pg_trigger where tgrelid='public.responsabilidades_setor'::regclass "
            "and not tgisinternal order by 1"
        )).scalars().all()
        assert triggers == ["responsabilidade_historico", "responsabilidade_insercao"]
        for role in ("anon", "service_role"):
            for priv in ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"):
                assert conn.scalar(text("select has_table_privilege(:r, 'public.responsabilidades_setor', :p)"),
                                   {"r": role, "p": priv}) is False
        assert conn.scalar(text(
            "select has_table_privilege('authenticated', 'public.responsabilidades_setor', 'DELETE')"
        )) is False


def test_second_apply_of_the_complement_is_refused(lab):
    with pytest.raises(SystemExit) as refused:
        _apply(lab["libpq"], COMPLEMENT)
    assert "já está registrada" in str(refused.value)


def test_complement_failure_midway_leaves_r1_schema_intact(rls_database_url):  # noqa: F811
    with _disposable_database(rls_database_url, "r4atom") as (engine, libpq):
        _apply(libpq, TARGET)
        # Conflito sintético no fim do arquivo: a função nova já existe.
        with engine.begin() as conn:
            conn.exec_driver_sql(
                "create function public.responsabilidade_validar_insercao() returns trigger "
                "language plpgsql as $$ begin return new; end $$"
            )
        with pytest.raises(psycopg2.errors.DuplicateFunction):
            _apply(libpq, COMPLEMENT)
        with engine.connect() as conn:
            cols = set(conn.scalars(text(
                "select column_name from information_schema.columns where table_name='responsabilidades_setor'")))
            assert not cols & {"anulada_em", "anulada_por", "anulacao_motivo", "retifica_id"}
            names = set(conn.scalars(text(
                "select conname from pg_constraint where conrelid='public.responsabilidades_setor'::regclass")))
            assert OLD_EXCL in names and NEW_EXCL not in names
            assert conn.scalar(text("select count(*) from schema_migrations where name=:n"),
                               {"n": COMPLEMENT}) == 0
            body = conn.scalar(text("select prosrc from pg_proc where proname='responsabilidade_preservar_historico'"))
            assert "anulada" not in body
        with engine.begin() as conn:
            conn.exec_driver_sql("drop function public.responsabilidade_validar_insercao()")
        _apply(libpq, COMPLEMENT)


def test_complement_respects_lock_timeout_and_then_applies(rls_database_url):  # noqa: F811
    with _disposable_database(rls_database_url, "r4lock") as (engine, libpq):
        _apply(libpq, TARGET)
        holder = engine.connect()
        tx = holder.begin()
        holder.exec_driver_sql("select count(*) from responsabilidades_setor")  # ACCESS SHARE aberto
        started = time.monotonic()
        try:
            with pytest.raises(psycopg2.errors.LockNotAvailable):
                _apply(libpq, COMPLEMENT)
            waited = time.monotonic() - started
        finally:
            tx.rollback()
            holder.close()
        assert 1.5 <= waited < 10, waited
        with engine.connect() as conn:
            assert conn.scalar(text("select count(*) from schema_migrations where name=:n"),
                               {"n": COMPLEMENT}) == 0
        started = time.monotonic()
        _apply(libpq, COMPLEMENT)
        assert time.monotonic() - started < 10


# --------------------------------------------------------------------------
# Fluxo da aplicação: anular, corrigir, auditar
# --------------------------------------------------------------------------
def test_annulment_frees_the_period_and_is_audited(api, lab):
    wrong = _assign(api)
    assert wrong.status_code == 201, wrong.text
    rid = wrong.json()["id"]
    assert _assign(api, pessoa_id=str(PESSOA_A2)).status_code == 409

    done = _retificar(api, rid, motivo=f"   {MOTIVO}   ")
    assert done.status_code == 200, done.text
    body = done.json()
    assert body["correcao"] is None
    annulled = body["anulada"]
    assert annulled["id"] == rid and annulled["anulada_por"] == str(USERS["admin_a"][0])
    assert annulled["anulacao_motivo"] == MOTIVO and annulled["anulada_em"] is not None
    row = _row(lab["engine"], rid)
    # Registro preservado: pessoa, período, autor original continuam iguais.
    assert (str(row["pessoa_id"]), row["inicio"], row["fim"]) == (str(PESSOA_A1), HOJE - timedelta(days=30),
                                                                 HOJE - timedelta(days=10))
    assert row["atribuida_por"] == USERS["admin_a"][0]
    # Período liberado para o lançamento legítimo.
    assert _assign(api, pessoa_id=str(PESSOA_A2)).status_code == 201


def test_correction_in_the_same_transaction_links_to_the_annulled_row(api, lab):
    rid = _assign(api).json()["id"]
    correction = {"pessoa_id": str(PESSOA_A2), "setor": "agenda",
                  "inicio": (HOJE - timedelta(days=30)).isoformat(), "fim": (HOJE - timedelta(days=10)).isoformat()}
    done = _retificar(api, rid, user="pastor_a", correcao=correction)
    assert done.status_code == 200, done.text
    fixed = done.json()["correcao"]
    assert fixed["retifica_id"] == rid and fixed["pessoa_id"] == str(PESSOA_A2)
    assert fixed["atribuida_por"] == str(USERS["pastor_a"][0]) and fixed["anulada_em"] is None
    assert done.json()["anulada"]["anulada_por"] == str(USERS["pastor_a"][0])
    # Cadeia: a correção pode ser anulada e corrigida de novo, sempre auditada.
    again = _retificar(api, fixed["id"], correcao=correction | {"pessoa_id": str(PESSOA_A1)})
    assert again.status_code == 200, again.text
    assert again.json()["correcao"]["retifica_id"] == fixed["id"]


def test_conflicting_correction_rolls_back_the_annulment(api, lab):
    rid = _assign(api).json()["id"]
    other = _assign(api, setor="consolidacao", inicio=(HOJE - timedelta(days=30)).isoformat()).json()["id"]
    correction = {"pessoa_id": str(PESSOA_A2), "setor": "consolidacao",
                  "inicio": (HOJE - timedelta(days=20)).isoformat(), "fim": None}
    conflict = _retificar(api, rid, correcao=correction)
    assert conflict.status_code == 409
    assert _row(lab["engine"], rid)["anulada_em"] is None
    assert _row(lab["engine"], other)["anulada_em"] is None
    invalid = _retificar(api, rid, correcao=correction | {"setor": "agenda", "fim": correction["inicio"]})
    assert invalid.status_code == 422
    assert _row(lab["engine"], rid)["anulada_em"] is None


def test_annulment_is_single_and_separate_from_closing(api, lab):
    rid = _assign(api, inicio=HOJE.isoformat(), fim=None).json()["id"]
    assert _retificar(api, rid).status_code == 200
    assert _retificar(api, rid).status_code == 409
    closing = api.post(f"/responsabilidades/{rid}/encerrar",
                       json={"fim": (HOJE + timedelta(days=1)).isoformat()}, headers=_auth("admin_a"))
    assert closing.status_code == 409
    engine = lab["engine"]
    open_id = _assign(api, setor="consolidacao", inicio=HOJE.isoformat(), fim=None).json()["id"]
    for statement, params, code in [
        # anulada é imutável, inclusive o motivo
        ("update responsabilidades_setor set anulacao_motivo='Outro motivo qualquer' where id=:id", {"id": rid}, "23514"),
        # encerrar e anular no mesmo UPDATE
        ("update responsabilidades_setor set fim=:f, encerrada_por=:u, encerrada_em=clock_timestamp(), "
         "anulada_por=:u, anulacao_motivo=:m where id=:id",
         {"id": open_id, "f": HOJE + timedelta(days=2), "u": USERS["admin_a"][0], "m": MOTIVO}, "23514"),
        # hora da anulação não é do cliente; vínculo e retifica_id não são editáveis
        ("update responsabilidades_setor set anulada_em=now() where id=:id", {"id": open_id}, "42501"),
        ("update responsabilidades_setor set retifica_id=:r where id=:id", {"id": open_id, "r": rid}, "42501"),
        ("delete from responsabilidades_setor where id=:id", {"id": rid}, "42501"),
        # motivo fora do limite no banco
        ("update responsabilidades_setor set anulada_por=:u, anulacao_motivo='curto' where id=:id",
         {"id": open_id, "u": USERS["admin_a"][0]}, "23514"),
    ]:
        with pytest.raises(DBAPIError) as rejected:
            with _as_tenant(engine, CHURCH_A) as db:
                db.execute(text(statement), params)
        assert rejected.value.orig.pgcode == code, statement
    assert _row(engine, open_id)["anulada_em"] is None


def test_link_must_point_to_an_annulled_row_of_the_same_church(api, lab):
    engine = lab["engine"]
    valid = _assign(api).json()["id"]
    with pytest.raises(DBAPIError) as not_annulled:
        _insert_raw(engine, p=PESSOA_A2, s="consolidacao", r=uuid.UUID(valid))
    assert not_annulled.value.orig.pgcode == "23514"
    assert _retificar(api, valid).status_code == 200
    _insert_raw(engine, p=PESSOA_A2, s="consolidacao", r=uuid.UUID(valid))
    with pytest.raises(DBAPIError) as twice:
        _insert_raw(engine, p=PESSOA_A2, s="universidade_vida", r=uuid.UUID(valid))
    assert twice.value.orig.pgcode == "23505"
    with pytest.raises(DBAPIError) as born:
        with _as_tenant(engine, CHURCH_A) as db:
            db.execute(text(
                "insert into responsabilidades_setor(igreja_id,pessoa_id,setor,inicio,atribuida_por,anulada_por) "
                "values (:t,:p,'agenda',:i,:u,:u)"
            ), {"t": CHURCH_A, "p": PESSOA_A1, "i": HOJE, "u": USERS["admin_a"][0]})
    assert born.value.orig.pgcode == "42501"
    # Outra igreja não enxerga nem referencia a linha anulada da igreja A.
    with pytest.raises(DBAPIError) as cross:
        _insert_raw(engine, t=CHURCH_B, p=PESSOA_B1, u=USERS["admin_b"][0], r=uuid.UUID(valid))
    assert cross.value.orig.pgcode in {"23514", "23503"}
    assert _retificar(api, valid, user="admin_b").status_code == 404


def test_readers_exclude_annulled_rows_but_history_shows_the_mark(api, lab):
    from app.services.responsabilidades import vigentes_em

    rid = _assign(api).json()["id"]
    inside = (HOJE - timedelta(days=20)).isoformat()
    assert [r["id"] for r in api.get("/responsabilidades", params={"em": inside, "setor": "agenda"},
                                     headers=_auth("admin_a")).json()] == [rid]
    assert _retificar(api, rid).status_code == 200
    assert api.get("/responsabilidades", params={"em": inside, "setor": "agenda"},
                   headers=_auth("admin_a")).json() == []
    with _as_tenant(lab["engine"], CHURCH_A) as db:
        assert vigentes_em(db, igreja_id=CHURCH_A, em=HOJE - timedelta(days=20), setor="agenda") == []
    history = {r["id"]: r for r in api.get("/responsabilidades", params={"setor": "agenda", "ciente_anulacao": "true"},
                                           headers=_auth("admin_a")).json()}
    marked = history[rid]
    assert marked["anulada_em"] is not None and marked["anulacao_motivo"] == MOTIVO
    assert marked["anulada_por"] == str(USERS["admin_a"][0])


def test_old_tab_listing_drops_annulled_rows_before_paginating(api, lab):
    # Três períodos encerrados e não sobrepostos; o primeiro e o segundo são anulados.
    ids = []
    for start in (90, 60, 30):
        created = _assign(api, inicio=(HOJE - timedelta(days=start)).isoformat(),
                          fim=(HOJE - timedelta(days=start - 10)).isoformat())
        assert created.status_code == 201, created.text
        ids.append(created.json()["id"])
    replacement = {"pessoa_id": str(PESSOA_A2), "setor": "agenda",
                   "inicio": (HOJE - timedelta(days=90)).isoformat(), "fim": (HOJE - timedelta(days=80)).isoformat()}
    fixed = _retificar(api, ids[0], correcao=replacement).json()["correcao"]["id"]
    assert _retificar(api, ids[1]).status_code == 200

    def listed(**params):
        response = api.get("/responsabilidades", params={"setor": "agenda", **params}, headers=_auth("admin_a"))
        assert response.status_code == 200, response.text
        return [row["id"] for row in response.json()]

    assert listed() == [fixed, ids[2]]
    # A página não encolhe nem pula linha: o filtro vem antes de limit/offset.
    assert [listed(limit=1, offset=n) for n in range(3)] == [[fixed], [ids[2]], []]
    assert len(listed(ciente_anulacao="true")) == 4
    assert set(listed(ciente_anulacao="true")) == {*ids, fixed}


def test_other_roles_and_closed_guard_cannot_rectify(api, lab, monkeypatch):
    from app.config import get_settings

    rid = _assign(api).json()["id"]
    for user in ("lider_g12_a", "lider_consol_a", "membro_a", "operador_a"):
        assert _retificar(api, rid, user=user).status_code == 403
    monkeypatch.setattr(get_settings(), "responsabilidades_escrita_enabled", False)
    assert _retificar(api, rid).status_code == 503
    caps = api.get("/responsabilidades/capacidades", headers=_auth("admin_a")).json()
    # P2-R1: retificação só é anunciada quando a mesma guarda de escrita está aberta.
    assert caps == {"escrita_habilitada": False, "retificacao_disponivel": False}
    assert _row(lab["engine"], rid)["anulada_em"] is None
    monkeypatch.setattr(get_settings(), "responsabilidades_escrita_enabled", True)
    caps = api.get("/responsabilidades/capacidades", params={"ciente_anulacao": "true"}, headers=_auth("admin_a")).json()
    assert caps == {"escrita_habilitada": True, "retificacao_disponivel": True}
    assert _retificar(api, rid).status_code == 200


# --------------------------------------------------------------------------
# Exclusões aprovadas: Pessoa individual e igreja
# --------------------------------------------------------------------------
def test_approved_deletion_of_the_original_person_keeps_the_correction(api, lab):
    engine = lab["engine"]
    pessoa_x = uuid.uuid4()
    with engine.begin() as conn:
        conn.execute(text("insert into pessoas(id, igreja_id, nome, telefone) "
                          "values (:p, :t, 'Pessoa Fictícia X', '5500000070077')"), {"p": pessoa_x, "t": CHURCH_A})
    rid = _assign(api, pessoa_id=str(pessoa_x)).json()["id"]
    correction = {"pessoa_id": str(PESSOA_A2), "setor": "agenda",
                  "inicio": (HOJE - timedelta(days=30)).isoformat(), "fim": (HOJE - timedelta(days=10)).isoformat()}
    fixed = _retificar(api, rid, correcao=correction).json()["correcao"]
    before = _row(engine, fixed["id"])
    other = _assign(api, pessoa_id=str(PESSOA_A1), setor="universidade_vida").json()["id"]

    # Exclusão física aprovada da Pessoa X, no tenant, com o privilégio do app.
    with _as_tenant(engine, CHURCH_A) as db:
        db.execute(text("delete from pessoas where id=:p"), {"p": pessoa_x})

    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from responsabilidades_setor where id=:id"), {"id": rid}) == 0
    after = _row(engine, fixed["id"])
    assert after["retifica_id"] is None and after["igreja_id"] == CHURCH_A
    assert {k: v for k, v in after.items() if k != "retifica_id"} == \
        {k: v for k, v in before.items() if k != "retifica_id"}
    assert _row(engine, other)["pessoa_id"] == PESSOA_A1


def test_church_deletion_with_annulled_chain_finishes(api, lab):
    from app.services.tenant_deletion import TenantDeletionActor, delete_tenant_locally

    engine = lab["engine"]
    church_c, author, pessoa_c, pessoa_d = uuid.uuid4(), uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    with engine.begin() as conn:
        conn.execute(text("insert into igrejas(id, nome) values (:c, 'Igreja Delta Fictícia')"), {"c": church_c})
        conn.execute(text(
            "insert into app_users(id, igreja_id, clerk_user_id, nome, email, status) "
            "values (:u, :c, :k, 'Admin Delta Fictício', :e, 'ativo')"
        ), {"u": author, "c": church_c, "k": f"clerk-cap07a-delta-{author.hex[:6]}",
            "e": f"delta-{author.hex[:6]}@example.invalid"})
        conn.execute(text("insert into user_roles(igreja_id, user_id, papel) values (:c, :u, 'admin')"),
                     {"c": church_c, "u": author})
        conn.execute(text("insert into pessoas(id, igreja_id, nome, telefone) values "
                          "(:p, :c, 'Pessoa Delta Um', '5500000070081'), (:d, :c, 'Pessoa Delta Dois', '5500000070082')"),
                     {"p": pessoa_c, "d": pessoa_d, "c": church_c})
    wrong = _insert_raw(engine, t=church_c, p=pessoa_c, u=author)
    with _as_tenant(engine, church_c) as db:
        db.execute(text("update responsabilidades_setor set anulada_por=:u, anulacao_motivo=:m where id=:id"),
                   {"u": author, "m": MOTIVO, "id": wrong})
    _insert_raw(engine, t=church_c, p=pessoa_d, u=author, r=wrong)
    kept = _assign(api).json()["id"]

    session = Session(engine, future=True)
    try:
        result = delete_tenant_locally(session, church_c, TenantDeletionActor(author, "delta@example.invalid"))
        session.commit()
    finally:
        session.close()
    assert result.deleted_now is True
    with engine.connect() as conn:
        assert conn.scalar(text("select count(*) from responsabilidades_setor where igreja_id=:c"),
                           {"c": church_c}) == 0
        assert conn.scalar(text("select count(*) from responsabilidades_setor where id=:id"), {"id": kept}) == 1


# --------------------------------------------------------------------------
# Concorrência ordinária
# --------------------------------------------------------------------------
def test_concurrent_rectifications_of_the_same_row_admit_one(api, lab):
    rid = _assign(api).json()["id"]
    results: list[int] = []
    barrier = threading.Barrier(2)

    def worker(user: str) -> None:
        barrier.wait()
        results.append(_retificar(api, rid, user=user).status_code)

    threads = [threading.Thread(target=worker, args=(u,)) for u in ("admin_a", "pastor_a")]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(results) == [200, 409]


def test_engine_url_is_disposable(lab):
    # Guarda do laboratório: o banco é descartável e criado por este módulo.
    assert lab["engine"].url.database.startswith("cap07a_r4")
