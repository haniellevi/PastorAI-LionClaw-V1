"""Real PostgreSQL 17 + RLS integration tests for CAP27 pipeline/contacts queries.

Uses a disposable schema and NOBYPASSRLS role on the opt-in ``rls_database_url``
fixture (skipped cleanly offline when ``RLS_TEST_DATABASE_URL`` is unset, and
executed unconditionally in CI's ``rls-integration`` job).

Exercises only normal authorized reads with purely synthetic fixtures across
two fictitious tenants to prove:
  - ``GET /pipeline/summary`` and ``GET /pipeline`` agree on ``total`` for
    ``etapa=ganhar`` and ``novos-contatos + visitantes == total``;
  - ``q`` (including literal ``%`` wildcard escaping), ``group``, and
    multi-page pagination preserve CSIM, archived, tenant, and role scopes;
  - ``GET /contacts?view=pending&q=...`` preserves cell-link, archived,
    tenant, and role scope predicates under real SQL + RLS.
"""

from __future__ import annotations

import datetime as dt
import uuid
from collections.abc import Iterator

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

from app.db.session import get_db
from app.deps import CurrentUser, get_current_user
from app.routers import contacts, pipeline
from tests.conftest_rls import rls_database_url  # noqa: F401

pytestmark = pytest.mark.rls_integration

TENANT_A = uuid.UUID("11111111-1111-1111-1111-111111111111")
TENANT_B = uuid.UUID("22222222-2222-2222-2222-222222222222")

USER_PASTOR = uuid.UUID("11111111-0000-0000-0000-000000000101")
USER_CELL_LEADER = uuid.UUID("11111111-0000-0000-0000-000000000102")
USER_OPERATOR = uuid.UUID("11111111-0000-0000-0000-000000000103")
USER_MEMBER = uuid.UUID("11111111-0000-0000-0000-000000000104")

CELL_A1 = uuid.UUID("11111111-0000-0000-0000-000000000201")

P_CELL_LEADER = uuid.UUID("11111111-0000-0000-0000-000000000301")
P_NEW_EXPLICIT = uuid.UUID("11111111-0000-0000-0000-000000000302")
P_NEW_FALLBACK = uuid.UUID("11111111-0000-0000-0000-000000000303")
P_VIS_UNLINKED_DEC = uuid.UUID("11111111-0000-0000-0000-000000000304")
P_VIS_LINKED_CELL = uuid.UUID("11111111-0000-0000-0000-000000000305")
P_VIS_ASSIGNED_OP = uuid.UUID("11111111-0000-0000-0000-000000000306")
P_CONSOLIDAR = uuid.UUID("11111111-0000-0000-0000-000000000307")
P_CSIM = uuid.UUID("11111111-0000-0000-0000-000000000308")
P_ARCHIVED = uuid.UUID("11111111-0000-0000-0000-000000000309")
P_OTHER_TENANT = uuid.UUID("22222222-0000-0000-0000-000000000401")


@pytest.fixture(scope="module")
def cap27_rls_engine(rls_database_url):
    engine = create_engine(rls_database_url)
    suffix = uuid.uuid4().hex[:12]
    schema = f"cap27_rls_{suffix}"
    role = f"cap27_reader_{suffix}"

    with engine.begin() as conn:
        conn.exec_driver_sql(f"CREATE SCHEMA {schema}")
        conn.exec_driver_sql(f"CREATE ROLE {role} NOLOGIN NOBYPASSRLS")
        conn.exec_driver_sql(f"SET LOCAL search_path TO {schema}")
        conn.exec_driver_sql(
            """
            CREATE TABLE celulas (
                id uuid PRIMARY KEY,
                igreja_id uuid NOT NULL,
                nome text NOT NULL,
                lider_id uuid,
                dia_reuniao text,
                cobertura_espiritual text NOT NULL,
                anfitriao_id uuid,
                auxiliar_id uuid,
                endereco text,
                horario text,
                link_grupo text,
                link_localizacao text,
                mensagem_convite text,
                ativo boolean NOT NULL,
                created_at timestamptz NOT NULL DEFAULT now()
            )
            """
        )
        conn.exec_driver_sql(
            """
            CREATE TABLE pessoas (
                id uuid PRIMARY KEY,
                igreja_id uuid NOT NULL,
                nome text NOT NULL,
                telefone text NOT NULL,
                email text,
                genero text,
                faixa_etaria text,
                endereco text,
                tipo text,
                etapa text,
                subetapa text,
                presencas_celula integer NOT NULL DEFAULT 0,
                aceitou_jesus boolean NOT NULL DEFAULT false,
                acompanhamento text,
                origem text,
                primeiro_contato timestamptz,
                celula_id uuid,
                lider_id uuid,
                consentimento boolean NOT NULL DEFAULT false,
                optout boolean NOT NULL DEFAULT false,
                apto_proxima_cd boolean NOT NULL DEFAULT false,
                apto_lider boolean NOT NULL DEFAULT false,
                sem_interesse boolean NOT NULL DEFAULT false,
                sem_interesse_motivo text,
                arquivada_em timestamptz,
                arquivada_por uuid,
                arquivada_motivo text,
                created_at timestamptz NOT NULL DEFAULT now()
            )
            """
        )
        conn.exec_driver_sql(
            """
            CREATE TABLE app_users (
                id uuid PRIMARY KEY,
                igreja_id uuid NOT NULL,
                pessoa_id uuid
            )
            """
        )
        conn.exec_driver_sql(
            """
            CREATE TABLE celula_membro (
                id uuid PRIMARY KEY,
                igreja_id uuid NOT NULL,
                celula_id uuid NOT NULL,
                pessoa_id uuid NOT NULL,
                ativo boolean NOT NULL
            )
            """
        )
        conn.exec_driver_sql(
            """
            CREATE TABLE conversations (
                id uuid PRIMARY KEY,
                igreja_id uuid NOT NULL,
                pessoa_id uuid,
                assumido_por uuid
            )
            """
        )
        for table in (
            "celulas",
            "pessoas",
            "app_users",
            "celula_membro",
            "conversations",
        ):
            conn.exec_driver_sql(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
            conn.exec_driver_sql(f"ALTER TABLE {table} FORCE ROW LEVEL SECURITY")
            conn.exec_driver_sql(
                f"CREATE POLICY tenant_only ON {table} "
                "USING (igreja_id::text = current_setting('app.tenant_igreja_id', true))"
            )
        conn.exec_driver_sql(f"GRANT USAGE ON SCHEMA {schema} TO {role}")
        conn.exec_driver_sql(f"GRANT SELECT ON ALL TABLES IN SCHEMA {schema} TO {role}")

        conn.execute(
            text("INSERT INTO celulas (id, igreja_id, nome, lider_id, cobertura_espiritual, ativo) VALUES (:id, :tenant, :nome, :lider, 'Cobertura', true)"),
            {"id": CELL_A1, "tenant": TENANT_A, "nome": "Célula A1", "lider": P_CELL_LEADER},
        )
        conn.execute(
            text("INSERT INTO app_users (id, igreja_id, pessoa_id) VALUES (:id, :tenant, :pessoa)"),
            [
                {"id": USER_PASTOR, "tenant": TENANT_A, "pessoa": None},
                {"id": USER_CELL_LEADER, "tenant": TENANT_A, "pessoa": P_CELL_LEADER},
                {"id": USER_OPERATOR, "tenant": TENANT_A, "pessoa": None},
                {"id": USER_MEMBER, "tenant": TENANT_A, "pessoa": None},
            ],
        )

        t1 = dt.datetime(2026, 10, 1, 12, 0, tzinfo=dt.UTC)
        t2 = dt.datetime(2026, 10, 2, 12, 0, tzinfo=dt.UTC)
        t3 = dt.datetime(2026, 10, 3, 12, 0, tzinfo=dt.UTC)
        t4 = dt.datetime(2026, 10, 4, 12, 0, tzinfo=dt.UTC)
        t5 = dt.datetime(2026, 10, 5, 12, 0, tzinfo=dt.UTC)

        conn.execute(
            text(
                """
                INSERT INTO pessoas (
                    id, igreja_id, nome, telefone, email, tipo, etapa, subetapa,
                    presencas_celula, aceitou_jesus, acompanhamento, celula_id,
                    sem_interesse, arquivada_em, created_at
                ) VALUES (
                    :id, :tenant, :nome, :telefone, :email, :tipo, :etapa, :subetapa,
                    :presencas, :decisao, :acompanhamento, :celula_id,
                    :sem_interesse, :arquivada_em, :created_at
                )
                """
            ),
            [
                {
                    "id": P_CELL_LEADER,
                    "tenant": TENANT_A,
                    "nome": "Lider Celula",
                    "telefone": "11900000000",
                    "email": "lider@example.test",
                    "tipo": "membro",
                    "etapa": "discipular",
                    "subetapa": "consolidado",
                    "presencas": 10,
                    "decisao": True,
                    "acompanhamento": "consolidado",
                    "celula_id": CELL_A1,
                    "sem_interesse": False,
                    "arquivada_em": None,
                    "created_at": t1,
                },
                {
                    "id": P_NEW_EXPLICIT,
                    "tenant": TENANT_A,
                    "nome": "Ana Novo Contato",
                    "telefone": "11900000001",
                    "email": "ana.novo@example.test",
                    "tipo": "contato",
                    "etapa": None,
                    "subetapa": "novo_contato",
                    "presencas": 5,
                    "decisao": False,
                    "acompanhamento": None,
                    "celula_id": None,
                    "sem_interesse": False,
                    "arquivada_em": None,
                    "created_at": t1,
                },
                {
                    "id": P_NEW_FALLBACK,
                    "tenant": TENANT_A,
                    "nome": "Bruno Sem Visita",
                    "telefone": "11900000002",
                    "email": "bruno@example.test",
                    "tipo": "contato",
                    "etapa": "ganhar",
                    "subetapa": None,
                    "presencas": 0,
                    "decisao": False,
                    "acompanhamento": None,
                    "celula_id": None,
                    "sem_interesse": False,
                    "arquivada_em": None,
                    "created_at": t1,
                },
                {
                    "id": P_VIS_UNLINKED_DEC,
                    "tenant": TENANT_A,
                    "nome": "Carla Visitante Decisao",
                    "telefone": "11900000003",
                    "email": "carla@example.test",
                    "tipo": "visitante",
                    "etapa": "ganhar",
                    "subetapa": "visitante",
                    "presencas": 0,
                    "decisao": True,
                    "acompanhamento": None,
                    "celula_id": None,
                    "sem_interesse": False,
                    "arquivada_em": None,
                    "created_at": t2,
                },
                {
                    "id": P_VIS_LINKED_CELL,
                    "tenant": TENANT_A,
                    "nome": "Diego Visitante Celula",
                    "telefone": "11900000004",
                    "email": "diego@example.test",
                    "tipo": "visitante",
                    "etapa": None,
                    "subetapa": None,
                    "presencas": 2,
                    "decisao": False,
                    "acompanhamento": None,
                    "celula_id": CELL_A1,
                    "sem_interesse": False,
                    "arquivada_em": None,
                    "created_at": t3,
                },
                {
                    "id": P_VIS_ASSIGNED_OP,
                    "tenant": TENANT_A,
                    "nome": "Eva 100% Visitante",
                    "telefone": "11900000005",
                    "email": "eva@example.test",
                    "tipo": "visitante",
                    "etapa": "ganhar",
                    "subetapa": "visitante",
                    "presencas": 1,
                    "decisao": False,
                    "acompanhamento": None,
                    "celula_id": None,
                    "sem_interesse": False,
                    "arquivada_em": None,
                    "created_at": t4,
                },
                {
                    "id": P_CONSOLIDAR,
                    "tenant": TENANT_A,
                    "nome": "Filipe Consolidar",
                    "telefone": "11900000006",
                    "email": "filipe@example.test",
                    "tipo": "visitante",
                    "etapa": "consolidar",
                    "subetapa": "em_consolidacao",
                    "presencas": 3,
                    "decisao": True,
                    "acompanhamento": "em_consolidacao",
                    "celula_id": None,
                    "sem_interesse": False,
                    "arquivada_em": None,
                    "created_at": t5,
                },
                {
                    "id": P_CSIM,
                    "tenant": TENANT_A,
                    "nome": "Gabriel Sem Interesse",
                    "telefone": "11900000007",
                    "email": "gabriel@example.test",
                    "tipo": "contato",
                    "etapa": None,
                    "subetapa": "novo_contato",
                    "presencas": 0,
                    "decisao": False,
                    "acompanhamento": None,
                    "celula_id": None,
                    "sem_interesse": True,
                    "arquivada_em": None,
                    "created_at": t5,
                },
                {
                    "id": P_ARCHIVED,
                    "tenant": TENANT_A,
                    "nome": "Helena Visitante Arquivada",
                    "telefone": "11900000008",
                    "email": "helena@example.test",
                    "tipo": "visitante",
                    "etapa": "ganhar",
                    "subetapa": "visitante",
                    "presencas": 1,
                    "decisao": False,
                    "acompanhamento": None,
                    "celula_id": None,
                    "sem_interesse": False,
                    "arquivada_em": t5,
                    "created_at": t5,
                },
                {
                    "id": P_OTHER_TENANT,
                    "tenant": TENANT_B,
                    "nome": "Ana Outro Tenant",
                    "telefone": "11900000099",
                    "email": "ana.outro@example.test",
                    "tipo": "contato",
                    "etapa": "ganhar",
                    "subetapa": "novo_contato",
                    "presencas": 0,
                    "decisao": False,
                    "acompanhamento": None,
                    "celula_id": None,
                    "sem_interesse": False,
                    "arquivada_em": None,
                    "created_at": t5,
                },
            ],
        )

        conn.execute(
            text(
                "INSERT INTO celula_membro (id, igreja_id, celula_id, pessoa_id, ativo) "
                "VALUES (:id, :tenant, :celula, :pessoa, true)"
            ),
            [
                {
                    "id": uuid.uuid4(),
                    "tenant": TENANT_A,
                    "celula": CELL_A1,
                    "pessoa": P_CELL_LEADER,
                },
                {
                    "id": uuid.uuid4(),
                    "tenant": TENANT_A,
                    "celula": CELL_A1,
                    "pessoa": P_VIS_LINKED_CELL,
                },
            ],
        )
        conn.execute(
            text(
                "INSERT INTO conversations (id, igreja_id, pessoa_id, assumido_por) "
                "VALUES (:id, :tenant, :pessoa, :actor)"
            ),
            {
                "id": uuid.uuid4(),
                "tenant": TENANT_A,
                "pessoa": P_VIS_ASSIGNED_OP,
                "actor": USER_OPERATOR,
            },
        )

    try:
        yield engine, schema, role
    finally:
        with engine.begin() as conn:
            conn.exec_driver_sql(f"DROP SCHEMA {schema} CASCADE")
            conn.exec_driver_sql(f"DROP ROLE {role}")
        engine.dispose()


@pytest.fixture
def cap27_rls_client(cap27_rls_engine) -> Iterator[tuple[TestClient, dict]]:
    engine, schema, role = cap27_rls_engine
    principal = {"user_id": USER_PASTOR, "roles": frozenset({"pastor"})}

    with engine.connect() as conn:
        tx = conn.begin()
        conn.exec_driver_sql(f"SET LOCAL ROLE {role}")
        conn.exec_driver_sql(f"SET LOCAL search_path TO {schema}")
        conn.execute(
            text("SELECT set_config('app.tenant_igreja_id', :tenant, true)"),
            {"tenant": str(TENANT_A)},
        )
        with Session(bind=conn) as session:
            application = FastAPI()
            application.include_router(contacts.router)
            application.include_router(pipeline.router)
            application.dependency_overrides[get_db] = lambda: session
            application.dependency_overrides[get_current_user] = lambda: CurrentUser(
                app_user_id=str(principal["user_id"]),
                clerk_user_id="synthetic-cap27-rls",
                igreja_id=str(TENANT_A),
                email="cap27-rls@example.test",
                nome="CAP27 RLS",
                roles=principal["roles"],
            )
            with TestClient(application) as client:
                yield client, principal
        tx.rollback()


def test_pipeline_summary_and_list_consistency_with_groups_and_pagination_pg17(
    cap27_rls_client,
) -> None:
    client, _ = cap27_rls_client

    summary_resp = client.get("/pipeline/summary", params={"etapa": "ganhar"})
    assert summary_resp.status_code == 200, summary_resp.text
    summary = summary_resp.json()
    assert summary == {
        "total": 5,
        "novosContatos": 2,
        "visitantesSemCelula": 2,
        "visitantesComDecisao": 1,
    }

    all_resp = client.get("/pipeline", params={"etapa": "ganhar", "pageSize": 20})
    assert all_resp.status_code == 200, all_resp.text
    assert all_resp.json()["total"] == summary["total"]

    new_resp = client.get(
        "/pipeline", params={"etapa": "ganhar", "group": "novos-contatos", "pageSize": 20}
    )
    vis_resp = client.get(
        "/pipeline", params={"etapa": "ganhar", "group": "visitantes", "pageSize": 20}
    )
    assert new_resp.status_code == 200 and vis_resp.status_code == 200
    assert new_resp.json()["total"] == summary["novosContatos"]
    assert new_resp.json()["total"] + vis_resp.json()["total"] == summary["total"]

    new_ids = {item["id"] for item in new_resp.json()["items"]}
    vis_ids = {item["id"] for item in vis_resp.json()["items"]}
    all_ids = {item["id"] for item in all_resp.json()["items"]}
    assert new_ids == {str(P_NEW_EXPLICIT), str(P_NEW_FALLBACK)}
    assert vis_ids == {
        str(P_VIS_UNLINKED_DEC),
        str(P_VIS_LINKED_CELL),
        str(P_VIS_ASSIGNED_OP),
    }
    assert new_ids.isdisjoint(vis_ids)
    assert (new_ids | vis_ids) == all_ids

    # Pagination determinism across created_at ties (pageSize=2)
    paged_ids: list[str] = []
    for page in (1, 2, 3):
        page_resp = client.get(
            "/pipeline", params={"etapa": "ganhar", "page": page, "pageSize": 2}
        )
        assert page_resp.status_code == 200, page_resp.text
        assert page_resp.json()["total"] == 5
        paged_ids.extend(item["id"] for item in page_resp.json()["items"])
    assert len(paged_ids) == 5
    assert set(paged_ids) == all_ids


def test_pipeline_search_and_wildcards_preserve_counts_and_tenant_pg17(
    cap27_rls_client,
) -> None:
    client, _ = cap27_rls_client

    # "Ana" exists in TENANT_A (P_NEW_EXPLICIT) and TENANT_B (P_OTHER_TENANT)
    ana_summary = client.get(
        "/pipeline/summary", params={"etapa": "ganhar", "q": "Ana"}
    )
    ana_list = client.get("/pipeline", params={"etapa": "ganhar", "q": "Ana"})
    assert ana_summary.status_code == 200 and ana_list.status_code == 200
    assert ana_summary.json()["total"] == 1
    assert ana_summary.json()["novosContatos"] == 1
    assert ana_list.json()["total"] == 1
    assert [i["id"] for i in ana_list.json()["items"]] == [str(P_NEW_EXPLICIT)]

    # Literal '%' wildcard must match only "Eva 100% Visitante", not all rows
    pct_summary = client.get(
        "/pipeline/summary", params={"etapa": "ganhar", "q": "100%"}
    )
    pct_vis = client.get(
        "/pipeline",
        params={"etapa": "ganhar", "group": "visitantes", "q": "100%"},
    )
    pct_new = client.get(
        "/pipeline",
        params={"etapa": "ganhar", "group": "novos-contatos", "q": "100%"},
    )
    assert pct_summary.json() == {
        "total": 1,
        "novosContatos": 0,
        "visitantesSemCelula": 1,
        "visitantesComDecisao": 0,
    }
    assert pct_vis.json()["total"] == 1
    assert [i["id"] for i in pct_vis.json()["items"]] == [str(P_VIS_ASSIGNED_OP)]
    assert pct_new.json()["total"] == 0


@pytest.mark.parametrize(
    ("user_id", "roles", "expected_summary", "expected_ids"),
    [
        (
            USER_CELL_LEADER,
            frozenset({"lider_celula"}),
            {
                "total": 1,
                "novosContatos": 0,
                "visitantesSemCelula": 0,
                "visitantesComDecisao": 0,
            },
            [str(P_VIS_LINKED_CELL)],
        ),
        (
            USER_OPERATOR,
            frozenset({"operador"}),
            {
                "total": 1,
                "novosContatos": 0,
                "visitantesSemCelula": 1,
                "visitantesComDecisao": 0,
            },
            [str(P_VIS_ASSIGNED_OP)],
        ),
        (
            USER_MEMBER,
            frozenset({"membro"}),
            {
                "total": 0,
                "novosContatos": 0,
                "visitantesSemCelula": 0,
                "visitantesComDecisao": 0,
            },
            [],
        ),
    ],
)
def test_pipeline_restricted_roles_keep_scope_in_summary_and_list_pg17(
    cap27_rls_client, user_id, roles, expected_summary, expected_ids
) -> None:
    client, principal = cap27_rls_client
    principal["user_id"] = user_id
    principal["roles"] = roles

    summary_resp = client.get("/pipeline/summary", params={"etapa": "ganhar"})
    list_resp = client.get("/pipeline", params={"etapa": "ganhar"})
    assert summary_resp.status_code == 200 and list_resp.status_code == 200
    assert summary_resp.json() == expected_summary
    assert list_resp.json()["total"] == expected_summary["total"]
    assert [i["id"] for i in list_resp.json()["items"]] == expected_ids


def test_contacts_pending_search_respects_rls_and_role_scope_pg17(
    cap27_rls_client,
) -> None:
    client, principal = cap27_rls_client

    pastor_resp = client.get(
        "/contacts", params={"view": "pending", "q": "Visitante"}
    )
    assert pastor_resp.status_code == 200, pastor_resp.text
    assert pastor_resp.json()["searchSupported"] is True
    assert pastor_resp.json()["total"] == 2
    assert {i["id"] for i in pastor_resp.json()["items"]} == {
        str(P_VIS_UNLINKED_DEC),
        str(P_VIS_ASSIGNED_OP),
    }

    principal["user_id"] = USER_OPERATOR
    principal["roles"] = frozenset({"operador"})
    op_resp = client.get("/contacts", params={"view": "pending", "q": "Visitante"})
    assert op_resp.status_code == 200, op_resp.text
    assert op_resp.json()["total"] == 1
    assert [i["id"] for i in op_resp.json()["items"]] == [str(P_VIS_ASSIGNED_OP)]
