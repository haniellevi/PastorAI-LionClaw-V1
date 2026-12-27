"""Real PostgreSQL 17 + RLS integration checks for U5a / CAP-12 rule B3.

Uses an isolated disposable schema and a NOBYPASSRLS role (`authenticated`) on
the opt-in ``rls_database_url`` fixture (clean skip when ``RLS_TEST_DATABASE_URL``
is unset; executed unconditionally in CI's ``rls-integration`` job).

Exercises normal HTTP endpoints across two fictitious churches without mocks for
domain/router/RLS authorization, proving:
  1. B3 positive/negative eligibility: fixed ``INBOX_ROLES`` + implicit ``admin``
     pass; non-inbox roles (``membro``, ``lider_mult``, legacy ``secretaria``)
     are rejected (403) even when ``role_permissions`` grants ``inbox``; multi-role
     ride-along (removed from ``operador`` + legacy ``membro -> inbox``) is
     rejected (403); admin removal of ``inbox`` from a fixed role keeps 403.
  2. ``GET/PUT /roles/permissions`` and ``POST /assistant/message`` strip/refuse
     ``inbox`` outside ``INBOX_ROLES`` while preserving removal on fixed roles.
  3. Transfer via normal endpoints (``GET /team/inbox-lookup`` +
     ``POST /conversations/{id}/transfer``) succeeds to an eligible active
     same-tenant target, updates restricted visibility (old restricted holder
     gets 404, new restricted target sees the thread), rejects ineligible
     targets (422), and isolates Church B targets/conversations (404 via RLS).
  4. CAP-13 manual delivery regression: ``envioBloqueado`` and ``409`` block
     when consent is missing or opted out; confirmed current consent passes the
     CAP-13 check without any external send (``ALLOW_REAL_SENDS=false`` -> 503).
"""

from __future__ import annotations

import datetime as dt
import uuid
from collections.abc import Iterator
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Column, MetaData, Table, create_engine, text
from sqlalchemy.orm import sessionmaker

import app.db.session  # noqa: F401 - registers tenant after_begin listener
from app.config import get_settings
from app.db.models import (
    AgentConfig,
    AppUser,
    ConsentRecord,
    Conversation,
    Igreja,
    LlmCredential,
    Message,
    Pessoa,
    RolePermission,
    UserRole,
    WhatsappConnection,
)
from app.db.session import get_db
from app.domain.conversations import FULL_INBOX_ROLES, INBOX_ROLES, RESTRICTED_INBOX_ROLES
from app.services.clerk import ClerkIdentity, get_clerk_client
from app.services.evolution import get_evolution_client
from tests.conftest_rls import rls_database_url  # noqa: F401

pytestmark = pytest.mark.rls_integration

CHURCH_A = uuid.UUID("aaaaaaaa-1111-1111-1111-111111111111")
CHURCH_B = uuid.UUID("bbbbbbbb-2222-2222-2222-222222222222")

U_ADMIN_A = uuid.UUID("aaaa0000-0000-0000-0000-000000000001")
U_PASTOR_A = uuid.UUID("aaaa0000-0000-0000-0000-000000000002")
U_OP_A = uuid.UUID("aaaa0000-0000-0000-0000-000000000003")
U_CEL_A = uuid.UUID("aaaa0000-0000-0000-0000-000000000004")
U_G12_A = uuid.UUID("aaaa0000-0000-0000-0000-000000000005")
U_CONSOL_A = uuid.UUID("aaaa0000-0000-0000-0000-000000000006")
U_MEMBRO_A = uuid.UUID("aaaa0000-0000-0000-0000-000000000007")
U_MULT_A = uuid.UUID("aaaa0000-0000-0000-0000-000000000008")
U_SEC_A = uuid.UUID("aaaa0000-0000-0000-0000-000000000009")
U_OP_MEMBRO_A = uuid.UUID("aaaa0000-0000-0000-0000-00000000000a")
U_REVOKED_PASTOR_A = uuid.UUID("aaaa0000-0000-0000-0000-00000000000b")

U_ADMIN_B = uuid.UUID("bbbb0000-0000-0000-0000-000000000001")
U_PASTOR_B = uuid.UUID("bbbb0000-0000-0000-0000-000000000002")
U_OP_B = uuid.UUID("bbbb0000-0000-0000-0000-000000000003")
U_CEL_B = uuid.UUID("bbbb0000-0000-0000-0000-000000000004")
U_G12_B = uuid.UUID("bbbb0000-0000-0000-0000-000000000005")
U_CONSOL_B = uuid.UUID("bbbb0000-0000-0000-0000-000000000006")
U_MEMBRO_B = uuid.UUID("bbbb0000-0000-0000-0000-000000000007")
U_MULT_B = uuid.UUID("bbbb0000-0000-0000-0000-000000000008")

P_CONFIRMED_A = uuid.UUID("aaaa1000-0000-0000-0000-000000000001")
P_NOCONSENT_A = uuid.UUID("aaaa1000-0000-0000-0000-000000000002")
P_OPTOUT_A = uuid.UUID("aaaa1000-0000-0000-0000-000000000003")
P_CHURCH_B = uuid.UUID("bbbb1000-0000-0000-0000-000000000001")

CONV_OP_CONFIRMED_A = uuid.UUID("aaaa2000-0000-0000-0000-000000000001")
CONV_CEL_NOCONSENT_A = uuid.UUID("aaaa2000-0000-0000-0000-000000000002")
CONV_IA_OPTOUT_A = uuid.UUID("aaaa2000-0000-0000-0000-000000000003")
CONV_B = uuid.UUID("bbbb2000-0000-0000-0000-000000000001")


class _TokenClerk:
    """Resolve `Bearer <clerk_user_id>` purely in-memory with zero network."""

    def verify_session_token(self, token: str) -> ClerkIdentity:
        return ClerkIdentity(clerk_user_id=token, claims={"sub": token})


def _auth(clerk_user_id: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {clerk_user_id}"}


@pytest.fixture()
def b3_rls_env(rls_database_url: str) -> Iterator[tuple[sessionmaker, str]]:
    admin_engine = create_engine(rls_database_url, future=True)
    schema = f"cap12_b3_rls_{uuid.uuid4().hex[:12]}"
    scoped_engine = create_engine(
        rls_database_url,
        future=True,
        connect_args={"options": f"-c search_path={schema}"},
    )

    models = (
        Igreja,
        AppUser,
        UserRole,
        RolePermission,
        Pessoa,
        ConsentRecord,
        Conversation,
        Message,
        WhatsappConnection,
        AgentConfig,
        LlmCredential,
    )
    metadata = MetaData()
    tables: dict[str, Table] = {}

    try:
        with admin_engine.begin() as conn:
            conn.exec_driver_sql(
                "do $$ begin "
                "if not exists (select 1 from pg_roles where rolname = 'authenticated') then "
                "create role authenticated nologin noinherit nobypassrls; "
                "end if; end $$;"
            )
            conn.exec_driver_sql("alter role authenticated nobypassrls noinherit nologin")
            conn.exec_driver_sql(f'CREATE SCHEMA "{schema}"')
            conn.exec_driver_sql(f'SET LOCAL search_path TO "{schema}"')

            for model in models:
                table = Table(
                    model.__tablename__,
                    metadata,
                    *(
                        Column(
                            c.name,
                            c.type,
                            primary_key=c.primary_key,
                            nullable=c.nullable,
                            server_default=c.server_default,
                        )
                        for c in model.__table__.columns
                    ),
                )
                table.create(conn)
                tables[model.__tablename__] = table

            conn.exec_driver_sql(
                f"""
                CREATE OR REPLACE FUNCTION "{schema}".current_igreja_id()
                RETURNS uuid
                LANGUAGE sql
                STABLE
                SECURITY DEFINER
                SET search_path = "{schema}", pg_temp
                AS $fn$
                  SELECT coalesce(
                    nullif(current_setting('app.tenant_igreja_id', true), '')::uuid,
                    (
                      SELECT au.igreja_id
                      FROM "{schema}".app_users au
                      WHERE au.clerk_user_id = nullif(
                        coalesce(
                          nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub',
                          current_setting('request.jwt.claim.sub', true)
                        ),
                        ''
                      )
                      LIMIT 1
                    )
                  );
                $fn$;
                """
            )

            conn.exec_driver_sql('ALTER TABLE igrejas ENABLE ROW LEVEL SECURITY')
            conn.exec_driver_sql('ALTER TABLE igrejas FORCE ROW LEVEL SECURITY')
            conn.exec_driver_sql(
                'CREATE POLICY igrejas_self ON igrejas FOR SELECT '
                'USING (id = current_igreja_id())'
            )

            for name in (
                "app_users",
                "user_roles",
                "role_permissions",
                "pessoas",
                "consent_records",
                "conversations",
                "messages",
                "whatsapp_connections",
                "agent_configs",
                "llm_credentials",
            ):
                conn.exec_driver_sql(f"ALTER TABLE {name} ENABLE ROW LEVEL SECURITY")
                conn.exec_driver_sql(f"ALTER TABLE {name} FORCE ROW LEVEL SECURITY")
                conn.exec_driver_sql(
                    f"CREATE POLICY tenant_isolation ON {name} FOR ALL "
                    "USING (igreja_id = current_igreja_id()) "
                    "WITH CHECK (igreja_id = current_igreja_id())"
                )

            conn.exec_driver_sql(f'GRANT USAGE ON SCHEMA "{schema}" TO authenticated')
            conn.exec_driver_sql(
                f'GRANT EXECUTE ON FUNCTION "{schema}".current_igreja_id() TO authenticated'
            )
            conn.exec_driver_sql(
                f'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "{schema}" TO authenticated'
            )

            now = dt.datetime(2026, 12, 3, 12, 0, tzinfo=dt.timezone.utc)
            version = get_settings().agent_term_version

            conn.execute(
                tables["igrejas"].insert(),
                [
                    {"id": CHURCH_A, "nome": "Igreja Fictícia Alfa", "status": "ativa", "created_at": now},
                    {"id": CHURCH_B, "nome": "Igreja Fictícia Beta", "status": "ativa", "created_at": now},
                ],
            )

            users = [
                (U_ADMIN_A, CHURCH_A, "clerk-admin-a", "Admin Alfa", "ativo"),
                (U_PASTOR_A, CHURCH_A, "clerk-pastor-a", "Pastor Alfa", "ativo"),
                (U_OP_A, CHURCH_A, "clerk-op-a", "Operador Alfa", "ativo"),
                (U_CEL_A, CHURCH_A, "clerk-cel-a", "Líder Célula Alfa", "ativo"),
                (U_G12_A, CHURCH_A, "clerk-g12-a", "Líder G12 Alfa", "ativo"),
                (U_CONSOL_A, CHURCH_A, "clerk-consol-a", "Líder Consol Alfa", "ativo"),
                (U_MEMBRO_A, CHURCH_A, "clerk-membro-a", "Membro Alfa", "ativo"),
                (U_MULT_A, CHURCH_A, "clerk-mult-a", "Líder Mult Alfa", "ativo"),
                (U_SEC_A, CHURCH_A, "clerk-sec-a", "Secretaria Legada Alfa", "ativo"),
                (U_OP_MEMBRO_A, CHURCH_A, "clerk-op-membro-a", "Operador+Membro Alfa", "ativo"),
                (U_REVOKED_PASTOR_A, CHURCH_A, "clerk-revoked-a", "Pastor Revogado Alfa", "revogado"),
                (U_ADMIN_B, CHURCH_B, "clerk-admin-b", "Admin Beta", "ativo"),
                (U_PASTOR_B, CHURCH_B, "clerk-pastor-b", "Pastor Beta", "ativo"),
                (U_OP_B, CHURCH_B, "clerk-op-b", "Operador Beta", "ativo"),
                (U_CEL_B, CHURCH_B, "clerk-cel-b", "Líder Célula Beta", "ativo"),
                (U_G12_B, CHURCH_B, "clerk-g12-b", "Líder G12 Beta", "ativo"),
                (U_CONSOL_B, CHURCH_B, "clerk-consol-b", "Líder Consol Beta", "ativo"),
                (U_MEMBRO_B, CHURCH_B, "clerk-membro-b", "Membro Beta", "ativo"),
                (U_MULT_B, CHURCH_B, "clerk-mult-b", "Líder Mult Beta", "ativo"),
            ]
            conn.execute(
                tables["app_users"].insert(),
                [
                    {
                        "id": uid,
                        "igreja_id": tenant,
                        "clerk_user_id": clerk_id,
                        "nome": nome,
                        "email": f"{clerk_id}@example.invalid",
                        "status": status,
                        "created_at": now,
                    }
                    for uid, tenant, clerk_id, nome, status in users
                ],
            )

            role_rows = [
                (U_ADMIN_A, CHURCH_A, "admin"),
                (U_PASTOR_A, CHURCH_A, "pastor"),
                (U_OP_A, CHURCH_A, "operador"),
                (U_CEL_A, CHURCH_A, "lider_celula"),
                (U_G12_A, CHURCH_A, "lider_g12"),
                (U_CONSOL_A, CHURCH_A, "lider_consol"),
                (U_MEMBRO_A, CHURCH_A, "membro"),
                (U_MULT_A, CHURCH_A, "lider_mult"),
                (U_SEC_A, CHURCH_A, "secretaria"),
                (U_OP_MEMBRO_A, CHURCH_A, "operador"),
                (U_OP_MEMBRO_A, CHURCH_A, "membro"),
                (U_REVOKED_PASTOR_A, CHURCH_A, "pastor"),
                (U_ADMIN_B, CHURCH_B, "admin"),
                (U_PASTOR_B, CHURCH_B, "pastor"),
                (U_OP_B, CHURCH_B, "operador"),
                (U_CEL_B, CHURCH_B, "lider_celula"),
                (U_G12_B, CHURCH_B, "lider_g12"),
                (U_CONSOL_B, CHURCH_B, "lider_consol"),
                (U_MEMBRO_B, CHURCH_B, "membro"),
                (U_MULT_B, CHURCH_B, "lider_mult"),
            ]
            conn.execute(
                tables["user_roles"].insert(),
                [
                    {
                        "id": uuid.uuid4(),
                        "igreja_id": tenant,
                        "user_id": uid,
                        "papel": papel,
                    }
                    for uid, tenant, papel in role_rows
                ],
            )

            # Seed legacy non-inbox grants in Church A to prove B3 blocks them
            # at the database/API boundary, while fixed roles remain eligible.
            conn.execute(
                tables["role_permissions"].insert(),
                [
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "pastor", "tela": "dashboard"},
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "pastor", "tela": "inbox"},
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "operador", "tela": "dashboard"},
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "operador", "tela": "inbox"},
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "lider_celula", "tela": "dashboard"},
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "lider_celula", "tela": "inbox"},
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "lider_g12", "tela": "dashboard"},
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "lider_g12", "tela": "inbox"},
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "lider_consol", "tela": "dashboard"},
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "lider_consol", "tela": "inbox"},
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "membro", "tela": "dashboard"},
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "membro", "tela": "inbox"},
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "lider_mult", "tela": "dashboard"},
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "lider_mult", "tela": "inbox"},
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "secretaria", "tela": "dashboard"},
                    {"id": uuid.uuid4(), "igreja_id": CHURCH_A, "papel": "secretaria", "tela": "inbox"},
                ],
            )

            conn.execute(
                tables["pessoas"].insert(),
                [
                    {
                        "id": P_CONFIRMED_A,
                        "igreja_id": CHURCH_A,
                        "nome": "Contato Confirmado Alfa",
                        "telefone": "00000000001",
                        "tipo": "visitante",
                        "consentimento": True,
                        "optout": False,
                        "sem_interesse": False,
                        "created_at": now,
                    },
                    {
                        "id": P_NOCONSENT_A,
                        "igreja_id": CHURCH_A,
                        "nome": "Contato Sem Termo Alfa",
                        "telefone": "00000000002",
                        "tipo": "contato",
                        "consentimento": False,
                        "optout": False,
                        "sem_interesse": False,
                        "created_at": now,
                    },
                    {
                        "id": P_OPTOUT_A,
                        "igreja_id": CHURCH_A,
                        "nome": "Contato Optout Alfa",
                        "telefone": "00000000003",
                        "tipo": "contato",
                        "consentimento": True,
                        "optout": True,
                        "sem_interesse": False,
                        "created_at": now,
                    },
                    {
                        "id": P_CHURCH_B,
                        "igreja_id": CHURCH_B,
                        "nome": "Contato Beta",
                        "telefone": "00000000004",
                        "tipo": "visitante",
                        "consentimento": True,
                        "optout": False,
                        "sem_interesse": False,
                        "created_at": now,
                    },
                ],
            )

            conn.execute(
                tables["consent_records"].insert(),
                [
                    {
                        "id": uuid.uuid4(),
                        "igreja_id": CHURCH_A,
                        "pessoa_id": P_CONFIRMED_A,
                        "termo_versao": version,
                        "aceite_em": now,
                    },
                    {
                        "id": uuid.uuid4(),
                        "igreja_id": CHURCH_A,
                        "pessoa_id": P_OPTOUT_A,
                        "termo_versao": f"optout:{version}",
                        "aceite_em": now,
                    },
                    {
                        "id": uuid.uuid4(),
                        "igreja_id": CHURCH_B,
                        "pessoa_id": P_CHURCH_B,
                        "termo_versao": version,
                        "aceite_em": now,
                    },
                ],
            )

            conn.execute(
                tables["conversations"].insert(),
                [
                    {
                        "id": CONV_OP_CONFIRMED_A,
                        "igreja_id": CHURCH_A,
                        "pessoa_id": P_CONFIRMED_A,
                        "telefone": "00000000001",
                        "estado": "humano",
                        "assumido_por": U_OP_A,
                        "assumido_em": now,
                        "ultima_mensagem": "Mensagem fictícia confirmada",
                        "nao_lidas": 1,
                        "numero_oficial": True,
                        "updated_at": now,
                    },
                    {
                        "id": CONV_CEL_NOCONSENT_A,
                        "igreja_id": CHURCH_A,
                        "pessoa_id": P_NOCONSENT_A,
                        "telefone": "00000000002",
                        "estado": "humano",
                        "assumido_por": U_CEL_A,
                        "assumido_em": now,
                        "ultima_mensagem": "Mensagem fictícia sem termo",
                        "nao_lidas": 0,
                        "numero_oficial": True,
                        "updated_at": now - dt.timedelta(minutes=5),
                    },
                    {
                        "id": CONV_IA_OPTOUT_A,
                        "igreja_id": CHURCH_A,
                        "pessoa_id": P_OPTOUT_A,
                        "telefone": "00000000003",
                        "estado": "ia",
                        "assumido_por": None,
                        "assumido_em": None,
                        "ultima_mensagem": "Mensagem fictícia optout",
                        "nao_lidas": 0,
                        "numero_oficial": True,
                        "updated_at": now - dt.timedelta(minutes=10),
                    },
                    {
                        "id": CONV_B,
                        "igreja_id": CHURCH_B,
                        "pessoa_id": P_CHURCH_B,
                        "telefone": "00000000004",
                        "estado": "humano",
                        "assumido_por": U_PASTOR_B,
                        "assumido_em": now,
                        "ultima_mensagem": "Mensagem fictícia Beta",
                        "nao_lidas": 2,
                        "numero_oficial": True,
                        "updated_at": now,
                    },
                ],
            )

            conn.execute(
                tables["whatsapp_connections"].insert(),
                [
                    {
                        "id": uuid.uuid4(),
                        "igreja_id": CHURCH_A,
                        "numero": "00000000099",
                        "status": "online",
                        "instance": "inst-ficticia-alfa",
                    }
                ],
            )
            conn.execute(
                tables["agent_configs"].insert(),
                [
                    {
                        "id": uuid.uuid4(),
                        "igreja_id": CHURCH_A,
                        "comportamento": "Tom pastoral fictício.",
                        "ativo": True,
                    }
                ],
            )

        factory = sessionmaker(bind=scoped_engine, future=True)
        yield factory, schema
    finally:
        scoped_engine.dispose()
        with admin_engine.begin() as conn:
            conn.exec_driver_sql(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
        admin_engine.dispose()


def _client_for(app, factory: sessionmaker) -> TestClient:
    def _override_db():
        db = factory()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = _override_db
    app.dependency_overrides[get_clerk_client] = lambda: _TokenClerk()
    return TestClient(app)


def test_b3_fixed_roles_pass_and_non_inbox_roles_rejected_under_rls(app, b3_rls_env) -> None:
    factory, _ = b3_rls_env
    client = _client_for(app, factory)

    # C1 & C2: Default matrix (Church B has ZERO role_permissions rows):
    # all 5 fixed INBOX_ROLES + admin pass (200); lider_mult and membro get 403.
    for clerk_id in (
        "clerk-admin-b",
        "clerk-pastor-b",
        "clerk-op-b",
        "clerk-cel-b",
        "clerk-g12-b",
        "clerk-consol-b",
    ):
        assert client.get("/conversations", headers=_auth(clerk_id)).status_code == 200, clerk_id
    for clerk_id in ("clerk-membro-b", "clerk-mult-b"):
        assert client.get("/conversations", headers=_auth(clerk_id)).status_code == 403, clerk_id

    # Positive (Church A with role_permissions): admin + every fixed INBOX_ROLES member pass.
    assert set(FULL_INBOX_ROLES | RESTRICTED_INBOX_ROLES) == INBOX_ROLES
    for clerk_id in (
        "clerk-admin-a",
        "clerk-pastor-a",
        "clerk-op-a",
        "clerk-cel-a",
        "clerk-g12-a",
        "clerk-consol-a",
    ):
        resp = client.get("/conversations", headers=_auth(clerk_id))
        assert resp.status_code == 200, (clerk_id, resp.text)
        assert (
            client.get("/conversations/agent-status", headers=_auth(clerk_id)).status_code
            == 200
        )

    # Negative B3: legacy role_permissions rows granting `inbox` NEVER open it.
    for clerk_id in ("clerk-membro-a", "clerk-mult-a", "clerk-sec-a"):
        assert client.get("/conversations", headers=_auth(clerk_id)).status_code == 403
        assert (
            client.get("/conversations/agent-status", headers=_auth(clerk_id)).status_code
            == 403
        )
        assert (
            client.post(
                f"/conversations/{CONV_OP_CONFIRMED_A}/handoff",
                json={"to": "human"},
                headers=_auth(clerk_id),
            ).status_code
            == 403
        )
        assert (
            client.post(
                f"/conversations/{CONV_OP_CONFIRMED_A}/transfer",
                json={"toUserId": str(U_PASTOR_A)},
                headers=_auth(clerk_id),
            ).status_code
            == 403
        )
        assert client.get("/team/inbox-lookup", headers=_auth(clerk_id)).status_code == 403

        # Panel assistant must also omit `inbox` from suggestions.
        asst = client.post(
            "/assistant/message",
            json={"tenantId": str(CHURCH_A), "texto": "quero abrir a conversa do chat"},
            headers=_auth(clerk_id),
        )
        assert asst.status_code == 200
        assert "inbox" not in asst.json()["telasSugeridas"]


def test_b3_matrix_endpoint_strips_non_inbox_and_blocks_ride_along_under_rls(
    app, b3_rls_env
) -> None:
    factory, _ = b3_rls_env
    client = _client_for(app, factory)

    # GET /roles/permissions strips legacy non-inbox grants before returning.
    matrix_before = client.get("/roles/permissions", headers=_auth("clerk-pastor-a"))
    assert matrix_before.status_code == 200
    assert "inbox" not in matrix_before.json()["matriz"]["membro"]
    assert "inbox" not in matrix_before.json()["matriz"]["lider_mult"]
    assert "inbox" in matrix_before.json()["matriz"]["operador"]

    # Admin removes `inbox` from `operador` while attempting to grant it to `membro`/`lider_mult`.
    put_resp = client.put(
        "/roles/permissions",
        json={
            "matriz": {
                "pastor": ["dashboard", "inbox"],
                "lider_g12": ["dashboard", "inbox"],
                "lider_consol": ["dashboard", "inbox"],
                "lider_celula": ["dashboard", "inbox"],
                "operador": ["dashboard", "ganhar"],
                "lider_mult": ["dashboard", "g12", "inbox"],
                "membro": ["dashboard", "inbox"],
            }
        },
        headers=_auth("clerk-admin-a"),
    )
    assert put_resp.status_code == 200, put_resp.text
    saved = put_resp.json()["matriz"]
    assert "inbox" not in saved["membro"]
    assert "inbox" not in saved["lider_mult"]
    assert "inbox" not in saved["operador"]
    assert "inbox" in saved["pastor"]

    # C4: verify persisted role_permissions rows in PG17 omit `inbox` for
    # non-inbox roles and for `operador` after removal.
    with factory.begin() as db:
        from app.db.rls import set_tenant_context

        set_tenant_context(db, "clerk-admin-a")
        persisted_inbox_roles = {
            row
            for row in db.query(RolePermission.papel)
            .filter(RolePermission.tela == "inbox")
            .all()
        }
        assert ("membro",) not in persisted_inbox_roles
        assert ("lider_mult",) not in persisted_inbox_roles
        assert ("operador",) not in persisted_inbox_roles
        assert ("pastor",) in persisted_inbox_roles

    # C11: Church A matrix changes must not affect Church B defaults.
    assert client.get("/conversations", headers=_auth("clerk-op-b")).status_code == 200
    assert (
        "inbox"
        in client.get("/roles/permissions", headers=_auth("clerk-pastor-b")).json()["matriz"][
            "operador"
        ]
    )

    # Ride-along check: `operador + membro` must STILL get 403 even if DB has a
    # legacy `(membro, inbox)` row injected directly.
    with factory.begin() as db:
        from app.db.rls import set_tenant_context

        set_tenant_context(db, "clerk-admin-a")
        db.add(RolePermission(igreja_id=CHURCH_A, papel="membro", tela="inbox"))

    assert client.get("/conversations", headers=_auth("clerk-op-a")).status_code == 403
    assert client.get("/conversations", headers=_auth("clerk-op-membro-a")).status_code == 403
    asst = client.post(
        "/assistant/message",
        json={"tenantId": str(CHURCH_A), "texto": "atendimento no chat"},
        headers=_auth("clerk-op-membro-a"),
    )
    assert asst.status_code == 200
    assert "inbox" not in asst.json()["telasSugeridas"]

    # Pre-existing transfer behavior preserved (out of B3 scope): fixed INBOX_ROLES
    # remains eligible target even when `inbox` was removed from its matrix.
    lookup_a = client.get("/team/inbox-lookup", headers=_auth("clerk-pastor-a")).json()["items"]
    assert str(U_OP_A) in {item["usuarioId"] for item in lookup_a}
    transfer_to_removed_op = client.post(
        f"/conversations/{CONV_OP_CONFIRMED_A}/transfer",
        json={"toUserId": str(U_OP_A)},
        headers=_auth("clerk-admin-a"),
    )
    assert transfer_to_removed_op.status_code == 200
    assert client.get("/conversations", headers=_auth("clerk-op-a")).status_code == 403


def test_b3_visibility_transfer_and_cap13_with_two_churches_under_rls(
    app, b3_rls_env, monkeypatch
) -> None:
    monkeypatch.setattr(get_settings(), "allow_real_sends", False)
    factory, _ = b3_rls_env
    client = _client_for(app, factory)

    # 1. Visibility regression: Church A admin/pastor see 3 Church A threads (never Church B).
    for full_clerk in ("clerk-admin-a", "clerk-pastor-a"):
        listed = client.get("/conversations", headers=_auth(full_clerk))
        assert listed.status_code == 200
        ids = {item["id"] for item in listed.json()["items"]}
        assert ids == {
            str(CONV_OP_CONFIRMED_A),
            str(CONV_CEL_NOCONSENT_A),
            str(CONV_IA_OPTOUT_A),
        }
        assert str(CONV_B) not in ids
        # Cross-tenant thread is hidden by RLS (404).
        assert (
            client.get(
                f"/conversations/{CONV_B}/messages", headers=_auth(full_clerk)
            ).status_code
            == 404
        )

    # Restricted roles see ONLY threads assigned to them.
    op_list = client.get("/conversations", headers=_auth("clerk-op-a")).json()["items"]
    assert [item["id"] for item in op_list] == [str(CONV_OP_CONFIRMED_A)]
    assert op_list[0]["envioBloqueado"] is False

    cel_list = client.get("/conversations", headers=_auth("clerk-cel-a")).json()["items"]
    assert [item["id"] for item in cel_list] == [str(CONV_CEL_NOCONSENT_A)]
    assert cel_list[0]["envioBloqueado"] is True
    assert (
        client.get(
            f"/conversations/{CONV_OP_CONFIRMED_A}/messages",
            headers=_auth("clerk-cel-a"),
        ).status_code
        == 404
    )

    # C7: handoff concurrency (409 while held by another user) and release -> IA.
    handoff_conflict = client.post(
        f"/conversations/{CONV_OP_CONFIRMED_A}/handoff",
        json={"to": "human"},
        headers=_auth("clerk-pastor-a"),
    )
    assert handoff_conflict.status_code == 409
    assert handoff_conflict.json()["detail"]["error"] == "already_assumed"
    assert handoff_conflict.json()["detail"]["assumidoPor"] == str(U_OP_A)

    # C12 & C13: CAP-13 regression with simulated provider spy (zero real sends).
    evo_calls: list[tuple[str, str, str]] = []

    class _SpyEvolution:
        def send_text(self, instance: str, telefone: str, texto: str, *, igreja_id: object) -> bool:
            evo_calls.append((instance, telefone, texto))
            return True

    # Closed real EvolutionClient check first: unconfirmed/opt-out -> 409; confirmed -> 503.
    blocked_send = client.post(
        f"/conversations/{CONV_CEL_NOCONSENT_A}/messages",
        json={"texto": "Oi"},
        headers=_auth("clerk-cel-a"),
    )
    assert blocked_send.status_code == 409

    # Assume opt-out thread as pastor, verify 409 opt-out block, then release back to IA.
    assert (
        client.post(
            f"/conversations/{CONV_IA_OPTOUT_A}/handoff",
            json={"to": "human"},
            headers=_auth("clerk-pastor-a"),
        ).status_code
        == 200
    )
    optout_send = client.post(
        f"/conversations/{CONV_IA_OPTOUT_A}/messages",
        json={"texto": "Oi"},
        headers=_auth("clerk-pastor-a"),
    )
    assert optout_send.status_code == 409
    assert "não receber mensagens" in optout_send.json()["detail"]
    released = client.post(
        f"/conversations/{CONV_IA_OPTOUT_A}/handoff",
        json={"to": "ia"},
        headers=_auth("clerk-pastor-a"),
    )
    assert released.status_code == 200
    assert released.json() == {"estado": "ia", "assumidoPor": None}

    ok_gate_send = client.post(
        f"/conversations/{CONV_OP_CONFIRMED_A}/messages",
        json={"texto": "Oi"},
        headers=_auth("clerk-op-a"),
    )
    assert ok_gate_send.status_code == 503
    assert evo_calls == []

    # With simulated provider double: blocked never calls provider; confirmed persists and returns 200.
    app.dependency_overrides[get_evolution_client] = lambda: _SpyEvolution()
    assert (
        client.post(
            f"/conversations/{CONV_CEL_NOCONSENT_A}/messages",
            json={"texto": "Oi bloqueado"},
            headers=_auth("clerk-cel-a"),
        ).status_code
        == 409
    )
    assert evo_calls == []

    from app.routers import conversations as conversation_routes

    # Only this router's simulated dispatch sees the positive capability.
    # The actual settings and transport guard remain closed.
    with monkeypatch.context() as simulated:
        simulated.setattr(conversation_routes, "get_settings", lambda: SimpleNamespace(
            whatsapp_manual_reply_enabled=True, agent_term_version=get_settings().agent_term_version,
        ))
        sent_ok = client.post(
            f"/conversations/{CONV_OP_CONFIRMED_A}/messages",
            json={"texto": "Oi confirmado"},
            headers=_auth("clerk-op-a"),
        )
    assert sent_ok.status_code == 200, sent_ok.text
    assert sent_ok.json()["texto"] == "Oi confirmado"
    assert len(evo_calls) == 1
    assert evo_calls[0][1] == "00000000001"

    # 3. Normal transfer lookup + negative & positive transfer checks.
    lookup = client.get("/team/inbox-lookup", headers=_auth("clerk-op-a"))
    assert lookup.status_code == 200
    target_ids = {item["usuarioId"] for item in lookup.json()["items"]}
    assert {str(U_ADMIN_A), str(U_PASTOR_A), str(U_OP_A), str(U_CEL_A), str(U_G12_A), str(U_CONSOL_A)} <= target_ids
    assert str(U_MEMBRO_A) not in target_ids
    assert str(U_MULT_A) not in target_ids
    assert str(U_SEC_A) not in target_ids
    assert str(U_REVOKED_PASTOR_A) not in target_ids
    assert str(U_PASTOR_B) not in target_ids

    # Ineligible targets rejected (422 for non-inbox role even with legacy matrix row; 404 for Church B / revoked).
    for bad_target in (U_MEMBRO_A, U_MULT_A, U_SEC_A):
        resp = client.post(
            f"/conversations/{CONV_OP_CONFIRMED_A}/transfer",
            json={"toUserId": str(bad_target)},
            headers=_auth("clerk-op-a"),
        )
        assert resp.status_code == 422, (bad_target, resp.text)

    for hidden_target in (U_PASTOR_B, U_REVOKED_PASTOR_A):
        resp = client.post(
            f"/conversations/{CONV_OP_CONFIRMED_A}/transfer",
            json={"toUserId": str(hidden_target)},
            headers=_auth("clerk-op-a"),
        )
        assert resp.status_code == 404, (hidden_target, resp.text)

    # Normal positive transfer from operador to eligible restricted target (lider_g12).
    transfer_ok = client.post(
        f"/conversations/{CONV_OP_CONFIRMED_A}/transfer",
        json={"toUserId": str(U_G12_A)},
        headers=_auth("clerk-op-a"),
    )
    assert transfer_ok.status_code == 200, transfer_ok.text
    assert transfer_ok.json()["estado"] == "humano"
    assert transfer_ok.json()["assumidoPor"] == str(U_G12_A)

    # Old restricted holder no longer sees the transferred thread; new holder sees it.
    assert client.get("/conversations", headers=_auth("clerk-op-a")).json()["items"] == []
    assert (
        client.get(
            f"/conversations/{CONV_OP_CONFIRMED_A}/messages",
            headers=_auth("clerk-op-a"),
        ).status_code
        == 404
    )
    g12_items = client.get("/conversations", headers=_auth("clerk-g12-a")).json()["items"]
    assert [item["id"] for item in g12_items] == [str(CONV_OP_CONFIRMED_A)]
    assert g12_items[0]["envioBloqueado"] is False

    # Church B isolation intact after transfer (neither read nor mutated).
    b_items = client.get("/conversations", headers=_auth("clerk-pastor-b")).json()["items"]
    assert [item["id"] for item in b_items] == [str(CONV_B)]
    assert b_items[0]["assumidoPor"] == str(U_PASTOR_B)
    assert b_items[0]["estado"] == "humano"
    assert b_items[0]["ultimaMensagem"] == "Mensagem fictícia Beta"
