"""Provas reais PostgreSQL 17 + RLS para o recorte CAP28a (cadastro e edição de contatos).

Usa schema descartável, índice único parcial ``uq_pessoas_telefone_ativa``,
papel ``authenticated`` (``NOBYPASSRLS``) e ``FORCE ROW LEVEL SECURITY`` sobre
``rls_database_url`` (skip limpo offline sem a env var; executado integralmente
no job ``rls-integration`` do CI).

Exercita apenas operações ordinárias com duas igrejas fictícias, papéis
legítimos e rejeições esperadas (sem dados reais nem escalação de privilégio):
  1. ``POST /contacts`` por ``admin``, ``pastor``, ``lider_g12`` e
     ``lider_consol`` com persistência física, dedup canônico entre formatos
     equivalentes, coexistência entre Igreja A e Igreja B, e não-deduplicação
     contra pessoa arquivada; rejeição 403 para papéis restritos;
  2. ``GET /contacts/{id}`` e ``PATCH /contacts/{id}``: edição admin-only,
     limpeza explícita de campos opcionais com ``null``, atualização/limpeza de
     ``semInteresseMotivo`` sem reenviar ``semInteresse``, colisão 409 apenas
     contra outra pessoa ativa do mesmo tenant e isolamento cross-tenant (404);
  3. Regressões CAP13 (``envioBloqueado`` e 409 no envio manual) e CAP27
     (``GET /pipeline``, ``GET /pipeline/summary`` e ``GET /contacts``).
"""

from __future__ import annotations

import datetime as dt
import uuid
from contextlib import contextmanager
from collections.abc import Iterator

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import Column, Index, MetaData, Table, create_engine, text
from sqlalchemy.orm import Session, sessionmaker

import app.db.session  # noqa: F401 - registra listener after_begin do seam de tenant
from app.config import get_settings
from app.db.models import (
    AppUser,
    Celula,
    CelulaMembro,
    ConsentRecord,
    Conversation,
    Igreja,
    Pessoa,
    RolePermission,
    UserRole,
)
from app.db.session import get_db
from app.deps import CurrentUser
from app.routers import contacts, pipeline
from app.routers._common import PaginationParams
from app.routers.conversations import _respect_manual_contact_preference, list_conversations
from app.services.clerk import ClerkIdentity, get_clerk_client
from tests.conftest_rls import rls_database_url  # noqa: F401

pytestmark = pytest.mark.rls_integration

CHURCH_A = uuid.UUID("aaaa2800-0000-0000-0000-000000000001")
CHURCH_B = uuid.UUID("bbbb2800-0000-0000-0000-000000000002")

U_ADMIN_A = uuid.UUID("aaaa2801-0000-0000-0000-000000000001")
U_PASTOR_A = uuid.UUID("aaaa2801-0000-0000-0000-000000000002")
U_G12_A = uuid.UUID("aaaa2801-0000-0000-0000-000000000003")
U_CONSOL_A = uuid.UUID("aaaa2801-0000-0000-0000-000000000004")
U_CEL_A = uuid.UUID("aaaa2801-0000-0000-0000-000000000005")
U_OP_A = uuid.UUID("aaaa2801-0000-0000-0000-000000000006")
U_MEMBRO_A = uuid.UUID("aaaa2801-0000-0000-0000-000000000007")
U_ADMIN_B = uuid.UUID("bbbb2801-0000-0000-0000-000000000001")

P_ARCHIVED_A = uuid.UUID("aaaa2802-0000-0000-0000-000000000001")
P_CONSENT_A = uuid.UUID("aaaa2802-0000-0000-0000-000000000002")
P_OPTOUT_A = uuid.UUID("aaaa2802-0000-0000-0000-000000000003")
P_CHURCH_B = uuid.UUID("bbbb2802-0000-0000-0000-000000000001")

CONV_CONSENT_A = uuid.UUID("aaaa2803-0000-0000-0000-000000000002")
CONV_OPTOUT_A = uuid.UUID("aaaa2803-0000-0000-0000-000000000003")


class _TokenClerk:
    def verify_session_token(self, token: str) -> ClerkIdentity:
        return ClerkIdentity(clerk_user_id=token, claims={"sub": token})


def _auth(clerk_id: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {clerk_id}"}


@pytest.fixture()
def cap28a_rls_env(rls_database_url: str) -> Iterator[tuple[sessionmaker, str]]:
    admin_engine = create_engine(rls_database_url, future=True)
    schema = f"cap28a_rls_{uuid.uuid4().hex[:12]}"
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
        Celula,
        Pessoa,
        CelulaMembro,
        ConsentRecord,
        Conversation,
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

            Index(
                "uq_pessoas_telefone_ativa",
                tables["pessoas"].c.igreja_id,
                tables["pessoas"].c.telefone,
                unique=True,
                postgresql_where=text("arquivada_em IS NULL"),
            ).create(conn)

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

            conn.exec_driver_sql("ALTER TABLE igrejas ENABLE ROW LEVEL SECURITY")
            conn.exec_driver_sql("ALTER TABLE igrejas FORCE ROW LEVEL SECURITY")
            conn.exec_driver_sql(
                "CREATE POLICY igrejas_self ON igrejas FOR SELECT "
                "USING (id = current_igreja_id())"
            )

            for name in (
                "app_users",
                "user_roles",
                "role_permissions",
                "celulas",
                "pessoas",
                "celula_membro",
                "consent_records",
                "conversations",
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

            now = dt.datetime(2026, 12, 4, 10, 0, tzinfo=dt.timezone.utc)
            version = get_settings().agent_term_version

            conn.execute(
                tables["igrejas"].insert(),
                [
                    {"id": CHURCH_A, "nome": "Igreja Alfa Fictícia", "status": "ativa", "created_at": now},
                    {"id": CHURCH_B, "nome": "Igreja Beta Fictícia", "status": "ativa", "created_at": now},
                ],
            )

            users = [
                (U_ADMIN_A, CHURCH_A, "clerk-28a-admin-a", "Admin Alfa", "admin"),
                (U_PASTOR_A, CHURCH_A, "clerk-28a-pastor-a", "Pastor Alfa", "pastor"),
                (U_G12_A, CHURCH_A, "clerk-28a-g12-a", "G12 Alfa", "lider_g12"),
                (U_CONSOL_A, CHURCH_A, "clerk-28a-consol-a", "Consol Alfa", "lider_consol"),
                (U_CEL_A, CHURCH_A, "clerk-28a-cel-a", "Líder Célula Alfa", "lider_celula"),
                (U_OP_A, CHURCH_A, "clerk-28a-op-a", "Operador Alfa", "operador"),
                (U_MEMBRO_A, CHURCH_A, "clerk-28a-membro-a", "Membro Alfa", "membro"),
                (U_ADMIN_B, CHURCH_B, "clerk-28a-admin-b", "Admin Beta", "admin"),
            ]
            conn.execute(
                tables["app_users"].insert(),
                [
                    {
                        "id": uid,
                        "igreja_id": tenant,
                        "clerk_user_id": clerk_id,
                        "nome": nome,
                        "email": f"{clerk_id}@example.test",
                        "status": "ativo",
                        "created_at": now,
                    }
                    for uid, tenant, clerk_id, nome, _role in users
                ],
            )
            conn.execute(
                tables["user_roles"].insert(),
                [
                    {
                        "id": uuid.uuid4(),
                        "igreja_id": tenant,
                        "user_id": uid,
                        "papel": role,
                        "created_at": now,
                    }
                    for uid, tenant, _clerk_id, _nome, role in users
                ],
            )

            conn.execute(
                tables["pessoas"].insert(),
                [
                    {
                        "id": P_ARCHIVED_A,
                        "igreja_id": CHURCH_A,
                        "nome": "Arquivada Alfa",
                        "telefone": "+55 00 99999-0010",
                        "email": None,
                        "genero": None,
                        "tipo": "contato",
                        "etapa": None,
                        "subetapa": None,
                        "consentimento": False,
                        "optout": False,
                        "arquivada_em": now - dt.timedelta(days=5),
                        "created_at": now - dt.timedelta(days=10),
                    },
                    {
                        "id": P_CONSENT_A,
                        "igreja_id": CHURCH_A,
                        "nome": "Consentida Alfa",
                        "telefone": "00999990020",
                        "email": "consentida@example.test",
                        "genero": "f",
                        "tipo": "visitante",
                        "etapa": "ganhar",
                        "subetapa": "visitante",
                        "consentimento": True,
                        "optout": False,
                        "arquivada_em": None,
                        "created_at": now - dt.timedelta(days=2),
                    },
                    {
                        "id": P_OPTOUT_A,
                        "igreja_id": CHURCH_A,
                        "nome": "Optout Alfa",
                        "telefone": "00999990030",
                        "email": None,
                        "genero": None,
                        "tipo": "contato",
                        "etapa": None,
                        "subetapa": None,
                        "consentimento": True,
                        "optout": True,
                        "arquivada_em": None,
                        "created_at": now - dt.timedelta(days=2),
                    },
                    {
                        "id": P_CHURCH_B,
                        "igreja_id": CHURCH_B,
                        "nome": "Contato Beta",
                        "telefone": "00999990001",
                        "email": None,
                        "genero": None,
                        "tipo": "visitante",
                        "etapa": None,
                        "subetapa": None,
                        "consentimento": False,
                        "optout": False,
                        "arquivada_em": None,
                        "created_at": now - dt.timedelta(days=1),
                    },
                ],
            )

            conn.execute(
                tables["consent_records"].insert(),
                [
                    {
                        "id": uuid.uuid4(),
                        "igreja_id": CHURCH_A,
                        "pessoa_id": P_CONSENT_A,
                        "termo_versao": version,
                        "aceite_em": now - dt.timedelta(days=1),
                    },
                    {
                        "id": uuid.uuid4(),
                        "igreja_id": CHURCH_A,
                        "pessoa_id": P_OPTOUT_A,
                        "termo_versao": f"optout:{version}",
                        "aceite_em": now - dt.timedelta(days=1),
                    },
                ],
            )
            conn.execute(
                tables["conversations"].insert(),
                [
                    {
                        "id": CONV_CONSENT_A,
                        "igreja_id": CHURCH_A,
                        "pessoa_id": P_CONSENT_A,
                        "telefone": "00999990020",
                        "estado": "humano",
                        "nao_lidas": 0,
                        "numero_oficial": True,
                        "updated_at": now,
                    },
                    {
                        "id": CONV_OPTOUT_A,
                        "igreja_id": CHURCH_A,
                        "pessoa_id": P_OPTOUT_A,
                        "telefone": "00999990030",
                        "estado": "humano",
                        "nao_lidas": 0,
                        "numero_oficial": True,
                        "updated_at": now - dt.timedelta(minutes=5),
                    },
                ],
            )

        factory = sessionmaker(
            bind=scoped_engine, autoflush=False, autocommit=False, expire_on_commit=False, future=True
        )
        yield factory, schema
    finally:
        scoped_engine.dispose()
        with admin_engine.begin() as conn:
            conn.exec_driver_sql(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
        admin_engine.dispose()


def _make_client(factory: sessionmaker) -> TestClient:
    api = FastAPI()
    api.include_router(contacts.router)
    api.include_router(pipeline.router)

    def _override_db():
        db = factory()
        try:
            yield db
        finally:
            db.close()

    api.dependency_overrides[get_db] = _override_db
    api.dependency_overrides[get_clerk_client] = lambda: _TokenClerk()
    return TestClient(api)


@contextmanager
def _tenant_session(
    factory: sessionmaker, schema: str, igreja_id: uuid.UUID
) -> Iterator[Session]:
    """Abre uma nova sessão/transação escopada por RLS para leitura pós-commit."""
    with factory() as db, db.begin():
        db.execute(text(f"SET LOCAL search_path TO {schema}"))
        db.execute(
            text(
                "SELECT set_config('app.tenant_igreja_id', :ig, true), "
                "set_config('role', 'authenticated', true)"
            ),
            {"ig": str(igreja_id)},
        )
        yield db


def test_cap28a_create_dedup_edit_rls_cap13_cap27_pg17(cap28a_rls_env) -> None:
    factory, schema = cap28a_rls_env
    client = _make_client(factory)

    # 1. Papéis restritos não podem cadastrar (403)
    for clerk_id in ("clerk-28a-cel-a", "clerk-28a-op-a", "clerk-28a-membro-a"):
        denied = client.post(
            "/contacts",
            headers=_auth(clerk_id),
            json={"nome": "Bloqueado", "telefone": "00999990099"},
        )
        assert denied.status_code == 403

    # 2. Mesmo telefone existente na Igreja B não colide/deduplica na Igreja A
    created_resp = client.post(
        "/contacts",
        headers=_auth("clerk-28a-pastor-a"),
        json={
            "nome": "Novo Contato Alfa",
            "telefone": "(00) 99999-0001",
            "email": "alfa1@example.test",
            "genero": "M",
            "tipo": "contato",
            "origem": "painel",
        },
    )
    assert created_resp.status_code == 200, created_resp.text
    created = created_resp.json()
    assert created["deduped"] is False
    created_id = created["contact"]["id"]
    assert created_id != str(P_CHURCH_B)

    # 3. Dedup canônico (+55 / sem 9º dígito) por outro papel tenant-wide (lider_g12)
    dedup_resp = client.post(
        "/contacts",
        headers=_auth("clerk-28a-g12-a"),
        json={"nome": "Duplicado Canônico", "telefone": "550099990001"},
    )
    assert dedup_resp.status_code == 200, dedup_resp.text
    assert dedup_resp.json()["deduped"] is True
    assert dedup_resp.json()["contact"]["id"] == created_id

    # 4. Pessoa arquivada na Igreja A não bloqueia criar uma nova ativa (lider_consol)
    recreated_resp = client.post(
        "/contacts",
        headers=_auth("clerk-28a-consol-a"),
        json={"nome": "Nova Ativa Mesmo Fone Arquivada", "telefone": "00999990010"},
    )
    assert recreated_resp.status_code == 200, recreated_resp.text
    assert recreated_resp.json()["deduped"] is False
    recreated_id = recreated_resp.json()["contact"]["id"]
    assert recreated_id != str(P_ARCHIVED_A)

    # 5. CAP27: contato criado aparece em GET /pipeline (novos-contatos) e /pipeline/summary
    summary = client.get("/pipeline/summary", headers=_auth("clerk-28a-pastor-a")).json()
    pipe_items = client.get(
        "/pipeline",
        headers=_auth("clerk-28a-pastor-a"),
        params={"etapa": "ganhar", "group": "novos-contatos"},
    ).json()["items"]
    assert any(item["id"] == created_id for item in pipe_items)
    assert summary["novosContatos"] >= 2

    # 6. Detalhe GET /contacts/{id} e isolamento cross-tenant
    detail_ok = client.get(f"/contacts/{created_id}", headers=_auth("clerk-28a-pastor-a"))
    assert detail_ok.status_code == 200
    assert detail_ok.json()["consentimento"] is False
    assert detail_ok.json()["optout"] is False

    cross_detail = client.get(f"/contacts/{P_CHURCH_B}", headers=_auth("clerk-28a-admin-a"))
    assert cross_detail.status_code == 404

    # 7. PATCH /contacts/{id}: apenas admin; pastor recebe 403 sem mutar
    assert (
        client.patch(
            f"/contacts/{created_id}",
            headers=_auth("clerk-28a-pastor-a"),
            json={"nome": "Mutação Indevida"},
        ).status_code
        == 403
    )
    assert (
        client.patch(
            f"/contacts/{P_CHURCH_B}",
            headers=_auth("clerk-28a-admin-a"),
            json={"nome": "Cross Tenant"},
        ).status_code
        == 404
    )

    # 8. Admin edita, limpa email/genero/tipo com null e marca/atualiza/limpa CSIM motivo
    upd1 = client.patch(
        f"/contacts/{created_id}",
        headers=_auth("clerk-28a-admin-a"),
        json={
            "nome": "Contato Editado Alfa",
            "email": None,
            "genero": None,
            "tipo": None,
            "semInteresse": True,
            "semInteresseMotivo": "empresa",
        },
    )
    assert upd1.status_code == 200, upd1.text
    assert upd1.json()["email"] is None
    assert upd1.json()["genero"] is None
    assert upd1.json()["tipo"] is None
    assert upd1.json()["semInteresse"] is True
    assert upd1.json()["semInteresseMotivo"] == "empresa"

    # Releitura física em sessão/transação nova após commit
    with _tenant_session(factory, schema, CHURCH_A) as verify_db:
        persisted = verify_db.get(Pessoa, uuid.UUID(created_id))
        assert persisted is not None
        assert persisted.nome == "Contato Editado Alfa"
        assert persisted.email is None
        assert persisted.genero is None
        assert persisted.tipo is None
        assert persisted.sem_interesse is True
        assert persisted.sem_interesse_motivo == "empresa"

    # Contato com tipo=None permanece visível na visão "all"
    all_items = client.get(
        "/contacts", headers=_auth("clerk-28a-pastor-a"), params={"view": "all"}
    ).json()["items"]
    assert any(item["id"] == created_id and item["tipo"] is None for item in all_items)

    # Atualiza apenas semInteresseMotivo sem reenviar semInteresse e relê após commit
    upd2 = client.patch(
        f"/contacts/{created_id}",
        headers=_auth("clerk-28a-admin-a"),
        json={"semInteresseMotivo": "outra cidade"},
    )
    assert upd2.status_code == 200, upd2.text
    assert upd2.json()["semInteresseMotivo"] == "outra cidade"
    with _tenant_session(factory, schema, CHURCH_A) as verify_db:
        persisted2 = verify_db.get(Pessoa, uuid.UUID(created_id))
        assert persisted2 is not None
        assert persisted2.sem_interesse is True
        assert persisted2.sem_interesse_motivo == "outra cidade"

    # Limpa semInteresseMotivo com null e relê em sessão nova após commit
    upd3 = client.patch(
        f"/contacts/{created_id}",
        headers=_auth("clerk-28a-admin-a"),
        json={"semInteresseMotivo": None},
    )
    assert upd3.status_code == 200, upd3.text
    assert upd3.json()["semInteresseMotivo"] is None
    with _tenant_session(factory, schema, CHURCH_A) as verify_db:
        persisted3 = verify_db.get(Pessoa, uuid.UUID(created_id))
        assert persisted3 is not None
        assert persisted3.sem_interesse is True
        assert persisted3.sem_interesse_motivo is None

    # 9. CAP27: contato marcado como CSIM sai de GET /pipeline e aparece em view=csim
    pipe_after = client.get(
        "/pipeline", headers=_auth("clerk-28a-pastor-a"), params={"etapa": "ganhar"}
    ).json()["items"]
    assert all(item["id"] != created_id for item in pipe_after)
    csim_items = client.get(
        "/contacts", headers=_auth("clerk-28a-pastor-a"), params={"view": "csim"}
    ).json()["items"]
    assert any(item["id"] == created_id for item in csim_items)

    # 10. Colisão 409 no PATCH contra outra pessoa ativa (variação canônica),
    # inclusive quando o contato editado está arquivado (P1)
    conflict = client.patch(
        f"/contacts/{created_id}",
        headers=_auth("clerk-28a-admin-a"),
        json={"telefone": "+55 00 99999-0020"},
    )
    assert conflict.status_code == 409

    archived_conflict = client.patch(
        f"/contacts/{P_ARCHIVED_A}",
        headers=_auth("clerk-28a-admin-a"),
        json={"telefone": "00999990020"},
    )
    assert archived_conflict.status_code == 409
    with _tenant_session(factory, schema, CHURCH_A) as verify_db:
        archived_row = verify_db.get(Pessoa, P_ARCHIVED_A)
        assert archived_row is not None
        assert archived_row.telefone == "+55 00 99999-0010"

    # 11. CAP13: editar cadastro de P_CONSENT_A e P_OPTOUT_A preserva consentimento/optout
    assert (
        client.patch(
            f"/contacts/{P_CONSENT_A}",
            headers=_auth("clerk-28a-admin-a"),
            json={"nome": "Consentida Editada"},
        ).status_code
        == 200
    )
    assert (
        client.patch(
            f"/contacts/{P_OPTOUT_A}",
            headers=_auth("clerk-28a-admin-a"),
            json={"nome": "Optout Editada"},
        ).status_code
        == 200
    )

    with _tenant_session(factory, schema, CHURCH_A) as db:
        actor = CurrentUser(
            app_user_id=str(U_ADMIN_A),
            clerk_user_id="clerk-28a-admin-a",
            igreja_id=str(CHURCH_A),
            email="admin-a@example.test",
            nome="Admin Alfa",
            roles=frozenset({"admin"}),
        )
        convs = {
            item.pessoaId: item
            for item in list_conversations(PaginationParams(page=1, page_size=20), db=db, current_user=actor).items
        }
        assert convs[str(P_CONSENT_A)].envioBloqueado is False
        assert convs[str(P_OPTOUT_A)].envioBloqueado is True

        conv_consent = db.get(Conversation, CONV_CONSENT_A)
        conv_optout = db.get(Conversation, CONV_OPTOUT_A)
        assert conv_consent is not None and conv_optout is not None
        _respect_manual_contact_preference(db, conv_consent)
        with pytest.raises(HTTPException) as exc:
            _respect_manual_contact_preference(db, conv_optout)
        assert exc.value.status_code == 409

        # Pessoa criada manualmente via POST nasce sem consentimento (bloqueada para envio)
        created_person = db.get(Pessoa, uuid.UUID(created_id))
        assert created_person is not None
        assert created_person.consentimento is False
        assert created_person.optout is False
        with pytest.raises(HTTPException) as exc_new:
            _respect_manual_contact_preference(
                db, Conversation(igreja_id=CHURCH_A, pessoa_id=created_person.id, telefone=created_person.telefone)
            )
        assert exc_new.value.status_code == 409

    # 12. Validação do outro tenant (Igreja B) após todas as mutações na Igreja A
    beta_detail = client.get(f"/contacts/{P_CHURCH_B}", headers=_auth("clerk-28a-admin-b"))
    assert beta_detail.status_code == 200, beta_detail.text
    assert beta_detail.json()["nome"] == "Contato Beta"
    assert beta_detail.json()["telefone"] == "00999990001"
    with _tenant_session(factory, schema, CHURCH_B) as db_b:
        assert db_b.get(Pessoa, uuid.UUID(created_id)) is None
        beta_row = db_b.get(Pessoa, P_CHURCH_B)
        assert beta_row is not None
        assert beta_row.nome == "Contato Beta"
        assert beta_row.telefone == "00999990001"
        assert beta_row.sem_interesse is False
