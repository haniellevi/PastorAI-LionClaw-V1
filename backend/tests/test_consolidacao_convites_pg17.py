"""CAP55b — convite de fonovisita (aceite em 24h) em PostgreSQL 17 + RLS forçada.

Schema descartável por teste, tabelas a partir do ORM, papel ``authenticated``
(NOBYPASSRLS), ``FORCE ROW LEVEL SECURITY`` e dados fictícios de duas igrejas.
A tabela ``consolidacao_convites`` vem do modelo ORM (checks, índice único
parcial e FKs compostas para ``app_users``). A FK para ``consolidacoes`` e o
gatilho de transição existem só na migration e são provados nos laboratórios;
a chave ``consolidacoes_igreja_id_id_key`` NÃO é criada aqui (R-06).
"""

from __future__ import annotations

import datetime as dt
import uuid
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import Column, MetaData, Table, create_engine, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session, sessionmaker

import app.db.session  # noqa: F401 - registra listener after_begin do seam de tenant
from app.db.models import (
    AppUser,
    Celula,
    CelulaMembro,
    Consolidacao,
    ConsolidacaoConvite,
    ConsolidacaoEtapa,
    Conversation,
    Igreja,
    Pessoa,
    UserRole,
    WorkQueueItem,
)
from app.db.session import get_db
from app.deps import CurrentUser
from app.routers import consolidacao_convites as convites_router
from app.routers import pipeline
from app.services import consolidacao_convites as convites_service
from app.services.clerk import ClerkIdentity, get_clerk_client
from tests.conftest_rls import rls_database_url  # noqa: F401

pytestmark = pytest.mark.rls_integration

A = uuid.UUID("aaaa5500-0000-0000-0000-000000000001")
B = uuid.UUID("bbbb5500-0000-0000-0000-000000000002")


def _u(n: int, tenant: str = "a") -> uuid.UUID:
    return uuid.UUID(f"{tenant * 4}5501-0000-0000-0000-{n:012d}")


def _p(n: int, tenant: str = "a") -> uuid.UUID:
    return uuid.UUID(f"{tenant * 4}5502-0000-0000-0000-{n:012d}")


def _k(n: int, tenant: str = "a") -> uuid.UUID:
    return uuid.UUID(f"{tenant * 4}5503-0000-0000-0000-{n:012d}")


U_PASTOR, U_CONSOL, U_G12, U_CEL, U_CEL2, U_MEMBRO, U_SEMPESSOA, U_INATIVO, U_ARQ = (
    _u(i) for i in range(1, 10)
)
U_ADMIN_B = _u(1, "b")
U_DESTACADO = _u(99)
P_PASTOR, P_CONSOL, P_G12, P_CEL, P_CEL2, P_MEMBRO, P_INATIVO, P_ARQ = (
    _p(i) for i in range(1, 9)
)
P1, P2, P3 = _p(11), _p(12), _p(13)
P_B = _p(1, "b")
K1, K2, K3 = _k(1), _k(2), _k(3)  # K1: membro da célula de U_CEL; K3 concluída
K_B = _k(1, "b")
CEL1, CEL2 = uuid.UUID("aaaa5504-0000-0000-0000-000000000001"), uuid.UUID(
    "aaaa5504-0000-0000-0000-000000000002"
)

CLERK = {
    U_PASTOR: "c55-pastor",
    U_CONSOL: "c55-consol",
    U_G12: "c55-g12",
    U_CEL: "c55-cel",
    U_CEL2: "c55-cel2",
    U_MEMBRO: "c55-membro",
    U_SEMPESSOA: "c55-sempessoa",
    U_INATIVO: "c55-inativo",
    U_ARQ: "c55-arq",
    U_ADMIN_B: "c55-admin-b",
}


class _TokenClerk:
    def verify_session_token(self, token: str) -> ClerkIdentity:
        return ClerkIdentity(clerk_user_id=token, claims={"sub": token})


def _auth(user: uuid.UUID) -> dict[str, str]:
    return {"Authorization": f"Bearer {CLERK[user]}"}


class _Key:
    def __init__(self) -> None:
        self.ativo_desde = ""
        self.fechamento = ""

    def settings(self):
        return SimpleNamespace(
            consolidacao_convites_ativo_desde=self.ativo_desde,
            consolidacao_convites_ultimo_fechamento=self.fechamento,
        )


_PLAIN_MODELS = (
    Igreja,
    AppUser,
    UserRole,
    Celula,
    Pessoa,
    CelulaMembro,
    Conversation,
    Consolidacao,
    ConsolidacaoEtapa,
    WorkQueueItem,
)


@pytest.fixture()
def env(rls_database_url: str, monkeypatch) -> Iterator[SimpleNamespace]:
    admin_engine = create_engine(rls_database_url, future=True)
    schema = f"cap55b_{uuid.uuid4().hex[:12]}"
    scoped = create_engine(
        rls_database_url,
        future=True,
        connect_args={"options": f"-c search_path={schema}"},
    )
    metadata = MetaData()
    try:
        with admin_engine.begin() as conn:
            conn.exec_driver_sql(
                "do $$ begin if not exists (select 1 from pg_roles where "
                "rolname = 'authenticated') then create role authenticated "
                "nologin noinherit nobypassrls; end if; end $$;"
            )
            conn.exec_driver_sql(f'CREATE SCHEMA "{schema}"')
            conn.exec_driver_sql(f'SET LOCAL search_path TO "{schema}"')
            for model in _PLAIN_MODELS:
                Table(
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
                ).create(conn)
            # Chave composta de app_users: declarada no ORM e criada pela d1a.
            conn.exec_driver_sql(
                "ALTER TABLE app_users ADD CONSTRAINT app_users_igreja_id_id_key "
                "UNIQUE (igreja_id, id)"
            )
            ConsolidacaoConvite.__table__.to_metadata(metadata).create(conn)
            conn.exec_driver_sql(
                f"""
                CREATE FUNCTION "{schema}".current_igreja_id() RETURNS uuid
                LANGUAGE sql STABLE SECURITY DEFINER
                SET search_path = "{schema}", pg_temp AS $fn$
                  SELECT coalesce(
                    nullif(current_setting('app.tenant_igreja_id', true), '')::uuid,
                    (SELECT au.igreja_id FROM "{schema}".app_users au
                      WHERE au.clerk_user_id = nullif(coalesce(
                        nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub',
                        current_setting('request.jwt.claim.sub', true)), '')
                      LIMIT 1));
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
                "celulas",
                "pessoas",
                "celula_membro",
                "conversations",
                "consolidacoes",
                "consolidacao_etapas",
                "consolidacao_convites",
                "work_queue_items",
            ):
                conn.exec_driver_sql(f"ALTER TABLE {name} ENABLE ROW LEVEL SECURITY")
                conn.exec_driver_sql(f"ALTER TABLE {name} FORCE ROW LEVEL SECURITY")
                conn.exec_driver_sql(
                    f"CREATE POLICY tenant_isolation ON {name} FOR ALL TO authenticated "
                    "USING (igreja_id = current_igreja_id()) "
                    "WITH CHECK (igreja_id = current_igreja_id())"
                )
            conn.exec_driver_sql(f'GRANT USAGE ON SCHEMA "{schema}" TO authenticated')
            conn.exec_driver_sql(
                f'GRANT EXECUTE ON FUNCTION "{schema}".current_igreja_id() TO authenticated'
            )
            conn.exec_driver_sql(
                f'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "{schema}" '
                "TO authenticated"
            )
            # Mesmo contrato da migration: sem DELETE/TRUNCATE no convite.
            conn.exec_driver_sql(
                "REVOKE ALL ON consolidacao_convites FROM authenticated"
            )
            conn.exec_driver_sql(
                "GRANT SELECT, INSERT, UPDATE ON consolidacao_convites TO authenticated"
            )
            _seed(conn)

        key = _Key()
        key.ativo_desde = "2026-01-01T00:00:00+00:00"
        monkeypatch.setattr(convites_service, "get_settings", key.settings)

        factory = sessionmaker(
            bind=scoped,
            autoflush=False,
            autocommit=False,
            expire_on_commit=False,
            future=True,
        )

        def admin_sql(sql: str, params: dict | None = None):
            with scoped.begin() as conn:
                result = conn.execute(text(sql), params or {})
                return result.all() if result.returns_rows else []

        yield SimpleNamespace(
            factory=factory,
            schema=schema,
            key=key,
            sql=admin_sql,
            client=_make_client(factory),
        )
    finally:
        scoped.dispose()
        with admin_engine.begin() as conn:
            conn.exec_driver_sql(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
        admin_engine.dispose()


def _seed(conn) -> None:
    now = dt.datetime(2026, 12, 4, 10, 0, tzinfo=dt.UTC)
    conn.execute(
        text("insert into igrejas (id, nome, status, created_at) values (:a, 'Igreja Alfa Ficticia', 'ativa', :n), (:b, 'Igreja Beta Ficticia', 'ativa', :n)"),
        {"a": A, "b": B, "n": now},
    )
    pessoas = [
        (P_PASTOR, A, "Pastor Ficticio"),
        (P_CONSOL, A, "Consolidador Ficticio"),
        (P_G12, A, "G12 Ficticio"),
        (P_CEL, A, "Lider Celula Ficticio"),
        (P_CEL2, A, "Lider Celula Dois"),
        (P_MEMBRO, A, "Membro Ficticio"),
        (P_INATIVO, A, "Inativo Ficticio"),
        (P_ARQ, A, "Arquivado Ficticio"),
        (P1, A, "Contato Um"),
        (P2, A, "Contato Dois"),
        (P3, A, "Contato Tres"),
        (P_B, B, "Contato Beta"),
    ]
    for i, (pid, tenant, nome) in enumerate(pessoas):
        conn.execute(
            text(
                "insert into pessoas (id, igreja_id, nome, telefone, arquivada_em, created_at) "
                "values (:id, :ig, :nome, :tel, :arq, :n)"
            ),
            {
                "id": pid,
                "ig": tenant,
                "nome": nome,
                "tel": f"0099990{i:04d}",
                "arq": now if pid == P_ARQ else None,
                "n": now,
            },
        )
    users = [
        (U_PASTOR, A, P_PASTOR, "pastor", "ativo"),
        (U_CONSOL, A, P_CONSOL, "lider_consol", "ativo"),
        (U_G12, A, P_G12, "lider_g12", "ativo"),
        (U_CEL, A, P_CEL, "lider_celula", "ativo"),
        (U_CEL2, A, P_CEL2, "lider_celula", "ativo"),
        (U_MEMBRO, A, P_MEMBRO, "membro", "ativo"),
        (U_SEMPESSOA, A, None, "lider_consol", "ativo"),
        (U_INATIVO, A, P_INATIVO, "lider_g12", "inativo"),
        (U_ARQ, A, P_ARQ, "lider_g12", "ativo"),
        (U_ADMIN_B, B, None, "admin", "ativo"),
    ]
    for uid, tenant, pid, role, status in users:
        conn.execute(
            text(
                "insert into app_users (id, igreja_id, clerk_user_id, pessoa_id, nome, email, status, created_at) "
                "values (:id, :ig, :clerk, :pid, :nome, :email, :st, :n)"
            ),
            {
                "id": uid,
                "ig": tenant,
                "clerk": CLERK[uid],
                "pid": pid,
                "nome": f"Usuario {role}",
                "email": f"{CLERK[uid]}@example.test",
                "st": status,
                "n": now,
            },
        )
        conn.execute(
            text(
                "insert into user_roles (id, igreja_id, user_id, papel) "
                "values (:id, :ig, :uid, :papel)"
            ),
            {"id": uuid.uuid4(), "ig": tenant, "uid": uid, "papel": role},
        )
    # Admin de plataforma destacado (igreja_id NULL), sem acesso HTTP.
    conn.execute(
        text(
            "insert into app_users (id, igreja_id, nome, email, status, created_at) "
            "values (:id, null, 'Plataforma', 'plataforma@example.test', 'ativo', :n)"
        ),
        {"id": U_DESTACADO, "n": now},
    )
    for cid, lider in ((CEL1, P_CEL), (CEL2, P_CEL2)):
        conn.execute(
            text(
                "insert into celulas (id, igreja_id, nome, cobertura_espiritual, lider_id, ativo) "
                "values (:id, :ig, 'Celula Ficticia', 'Cobertura', :lider, true)"
            ),
            {"id": cid, "ig": A, "lider": lider},
        )
    conn.execute(
        text(
            "insert into celula_membro (id, igreja_id, celula_id, pessoa_id, ativo) "
            "values (:id, :ig, :cel, :pid, true)"
        ),
        {"id": uuid.uuid4(), "ig": A, "cel": CEL1, "pid": P1},
    )
    for kid, tenant, pid, concluida in (
        (K1, A, P1, False),
        (K2, A, P2, False),
        (K3, A, P3, True),
        (K_B, B, P_B, False),
    ):
        conn.execute(
            text(
                "insert into consolidacoes (id, igreja_id, pessoa_id, concluida) "
                "values (:id, :ig, :pid, :c)"
            ),
            {"id": kid, "ig": tenant, "pid": pid, "c": concluida},
        )
    conn.execute(
        text(
            "insert into consolidacao_etapas (id, igreja_id, consolidacao_id, etapa, concluida) "
            "values (:id, :ig, :k, 'aceitou_jesus', true)"
        ),
        {"id": uuid.uuid4(), "ig": A, "k": K1},
    )


def _make_client(factory: sessionmaker) -> TestClient:
    api = FastAPI()
    api.include_router(pipeline.router)
    api.include_router(convites_router.router)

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
def _tenant(env, igreja_id: uuid.UUID | None) -> Iterator[Session]:
    with env.factory() as db, db.begin():
        db.execute(text(f'SET LOCAL search_path TO "{env.schema}"'))
        if igreja_id is not None:
            db.execute(
                text("select set_config('app.tenant_igreja_id', :ig, true)"),
                {"ig": str(igreja_id)},
            )
        db.execute(text("select set_config('role', 'authenticated', true)"))
        yield db


def _list(env, user, after: str | None = None):
    suffix = f"?after={after}" if after else ""
    return env.client.get(f"/consolidacao/convites{suffix}", headers=_auth(user))


def _invite(env, user, kid, rid):
    return env.client.post(
        f"/consolidacao/{kid}/convites",
        headers=_auth(user),
        json={"responsavelId": str(rid)},
    )


def _answer(env, user, kid, cid, aceitar: bool):
    return env.client.post(
        f"/consolidacao/{kid}/convites/{cid}/resposta",
        headers=_auth(user),
        json={"aceitar": aceitar},
    )


def _direct(env, user, kid, rid):
    return env.client.post(
        "/pipeline/assign-consolidador",
        headers=_auth(user),
        json={"consolidacaoId": str(kid), "responsavelId": str(rid)},
    )


def _db_now(env) -> dt.datetime:
    return env.sql("select clock_timestamp()")[0][0]


def _row(env, convite_id):
    return env.sql(
        "select status, encerrado_em, responsavel_anterior_id from consolidacao_convites where id = :id",
        {"id": convite_id},
    )[0]


def _responsavel(env, kid):
    return env.sql("select responsavel_id from consolidacoes where id = :id", {"id": kid})[0][0]


def _insert_pending(env, kid, rid, criada_em, anterior=None) -> uuid.UUID:
    cid = uuid.uuid4()
    env.sql(
        "insert into consolidacao_convites (id, igreja_id, consolidacao_id, responsavel_id, "
        "responsavel_anterior_id, atribuida_por, criada_em, prazo_aceite) values "
        "(:id, :ig, :k, :r, :ant, :por, :c, :c + interval '24 hours')",
        {"id": cid, "ig": A, "k": kid, "r": rid, "ant": anterior, "por": U_PASTOR, "c": criada_em},
    )
    return cid


def _ids(page) -> set[str]:
    return {item["id"] for item in page["items"]}


def test_coordenacao_le_a_igreja_paginacao_e_projecao_sem_gravar(env, monkeypatch) -> None:
    for user in (U_PASTOR, U_CONSOL):
        response = _list(env, user)
        assert response.status_code == 200, response.text
        assert _ids(response.json()) == {str(K1), str(K2)}  # K3 concluída fica fora
    k1 = next(i for i in _list(env, U_PASTOR).json()["items"] if i["id"] == str(K1))
    assert k1 == {
        "id": str(K1),
        "pessoaId": str(P1),
        "pessoaNome": "Contato Um",
        "responsavelId": None,
        "convite": None,
        "etapasConfirmadas": ["aceitou_jesus"],
        "tiposNecessarios": ["fonovisita"],
        "prazoConexao": None,
    }
    assert _list(env, U_MEMBRO).status_code == 403
    assert _ids(_list(env, U_ADMIN_B).json()) == {str(K_B)}  # igreja B isolada
    assert env.client.get(
        "/consolidacao/convites?after=nao-e-uuid", headers=_auth(U_PASTOR)
    ).status_code == 422

    monkeypatch.setattr(convites_router, "PAGE_SIZE", 1)
    first = _list(env, U_PASTOR).json()
    assert [i["id"] for i in first["items"]] == [str(K1)]
    assert first["nextCursor"] == str(K1)
    second = _list(env, U_PASTOR, after=first["nextCursor"]).json()
    assert [i["id"] for i in second["items"]] == [str(K2)]
    assert second["nextCursor"] is None

    now = _db_now(env)
    env.key.ativo_desde = (now - dt.timedelta(hours=72)).isoformat()
    antigo = _insert_pending(env, K1, U_CEL, now - dt.timedelta(hours=100))
    vencido = _insert_pending(env, K2, U_G12, now - dt.timedelta(hours=30))
    monkeypatch.setattr(convites_router, "PAGE_SIZE", 50)
    by_id = {i["id"]: i for i in _list(env, U_PASTOR).json()["items"]}
    assert by_id[str(K1)]["convite"]["status"] == "obsoleta"
    assert by_id[str(K2)]["convite"]["status"] == "expirada"
    assert _row(env, antigo)[0] == "atribuida"  # GET nunca grava
    assert _row(env, vencido)[0] == "atribuida"


_VAZIA = {"items": [], "nextCursor": None}


def test_lider_ve_so_responsabilidade_ou_convite_valido_dentro_do_escopo(
    env, monkeypatch
) -> None:
    # Sem responsabilidade nem convite: nada, mesmo com escopo amplo (g12).
    for user in (U_G12, U_CEL, U_CEL2):
        response = _list(env, user)
        assert response.status_code == 200, response.text
        assert response.json() == _VAZIA

    now = _db_now(env)
    env.key.ativo_desde = (now - dt.timedelta(hours=72)).isoformat()
    # Convites que não valem (anterior ao marco / vencido) não dão leitura.
    antigo = _insert_pending(env, K1, U_CEL, now - dt.timedelta(hours=100))
    vencido = _insert_pending(env, K2, U_G12, now - dt.timedelta(hours=30))
    assert _list(env, U_CEL).json() == _VAZIA
    assert _list(env, U_G12).json() == _VAZIA
    assert _row(env, antigo)[0] == "atribuida"
    assert _row(env, vencido)[0] == "atribuida"

    # Convite válido: só o destinatário passa a ver aquela linha.
    convite = _invite(env, U_PASTOR, K1, U_CEL).json()
    cel = _list(env, U_CEL).json()
    assert [i["id"] for i in cel["items"]] == [str(K1)]
    assert cel["items"][0]["convite"]["id"] == convite["id"]
    assert cel["items"][0]["convite"]["status"] == "atribuida"
    assert cel["items"][0]["responsavelId"] is None
    assert _list(env, U_G12).json() == _VAZIA
    assert _list(env, U_CEL2).json() == _VAZIA
    # Recusado: a leitura acaba.
    assert _answer(env, U_CEL, K1, convite["id"], False).json()["status"] == "recusada"
    assert _list(env, U_CEL).json() == _VAZIA

    # Responsável vê a própria linha, e só ela.
    env.sql("update consolidacoes set responsavel_id = :u where id = :k", {"u": U_G12, "k": K2})
    g12 = _list(env, U_G12).json()
    assert [i["id"] for i in g12["items"]] == [str(K2)]
    assert g12["items"][0]["responsavelId"] == str(U_G12)

    # Responsável fora do próprio escopo continua sem leitura.
    env.sql("update consolidacoes set responsavel_id = :u where id = :k", {"u": U_CEL2, "k": K1})
    assert _list(env, U_CEL2).json() == _VAZIA

    # Convite superado (responsável mudou depois do convite) não dá leitura.
    superado = _invite(env, U_PASTOR, K1, U_CEL).json()
    assert [i["id"] for i in _list(env, U_CEL).json()["items"]] == [str(K1)]
    env.sql("update consolidacoes set responsavel_id = :u where id = :k", {"u": U_CONSOL, "k": K1})
    assert _list(env, U_CEL).json() == _VAZIA
    assert _row(env, superado["id"])[0] == "atribuida"  # GET nunca grava

    # Paginação estável também para o líder.
    env.sql("update consolidacoes set responsavel_id = :u where id = :k", {"u": U_G12, "k": K1})
    monkeypatch.setattr(convites_router, "PAGE_SIZE", 1)
    first = _list(env, U_G12).json()
    assert [i["id"] for i in first["items"]] == [str(K1)]
    assert first["nextCursor"] == str(K1)
    second = _list(env, U_G12, after=first["nextCursor"]).json()
    assert [i["id"] for i in second["items"]] == [str(K2)]
    assert second["nextCursor"] is None
    assert _list(env, U_CEL).json() == _VAZIA


def test_convite_idempotente_substituicao_aceite_e_advance_stage(env) -> None:
    first = _invite(env, U_PASTOR, K1, U_CEL)
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["status"] == "atribuida"
    assert body["autoatribuicao"] is False
    criada, prazo = env.sql(
        "select criada_em, prazo_aceite from consolidacao_convites where id = :id",
        {"id": body["id"]},
    )[0]
    assert prazo - criada == dt.timedelta(hours=24)
    assert _responsavel(env, K1) is None  # convite não muda o responsável

    again = _invite(env, U_CONSOL, K1, U_CEL)
    assert again.status_code == 200 and again.json()["id"] == body["id"]

    other = _invite(env, U_PASTOR, K1, U_G12)
    assert other.status_code == 200 and other.json()["id"] != body["id"]
    assert _row(env, body["id"])[0] == "substituida"
    late = _answer(env, U_CEL, K1, body["id"], True)
    assert late.status_code == 200 and late.json()["status"] == "substituida"
    assert _responsavel(env, K1) is None

    assert _answer(env, U_CEL, K1, other.json()["id"], True).status_code == 403
    accepted = _answer(env, U_G12, K1, other.json()["id"], True)
    assert accepted.status_code == 200 and accepted.json()["status"] == "aceita"
    assert _responsavel(env, K1) == U_G12
    repeat = _answer(env, U_G12, K1, other.json()["id"], False)
    assert repeat.status_code == 200 and repeat.json()["status"] == "aceita"

    stage = env.client.post(
        "/pipeline/advance-stage",
        headers=_auth(U_G12),
        json={"consolidacaoId": str(K1), "etapa": "fonovisita"},
    )
    assert stage.status_code == 200, stage.text
    assert env.client.post(
        "/pipeline/advance-stage",
        headers=_auth(U_CEL),
        json={"consolidacaoId": str(K1), "etapa": "conectou_celula"},
    ).status_code == 403


def test_convite_recusas_de_papel_destino_escopo_e_estado(env) -> None:
    assert _invite(env, U_MEMBRO, K1, U_CEL).status_code == 403
    assert _invite(env, U_G12, K1, U_CEL).status_code == 403  # não é coordenação
    for destino in (U_SEMPESSOA, U_INATIVO, U_ARQ, U_MEMBRO, U_CEL2, U_ADMIN_B):
        response = _invite(env, U_PASTOR, K1, destino)
        assert response.status_code == 422, (destino, response.text)
        assert response.json()["detail"]
    assert _invite(env, U_PASTOR, K3, U_G12).status_code == 409  # concluída
    assert _invite(env, U_PASTOR, uuid.uuid4(), U_G12).status_code == 404
    assert _invite(env, U_PASTOR, K_B, U_G12).status_code == 404  # outra igreja
    env.sql("update consolidacoes set responsavel_id = :u where id = :k", {"u": U_G12, "k": K2})
    assert _invite(env, U_PASTOR, K2, U_G12).status_code == 409  # já é o responsável
    assert env.sql("select count(*) from consolidacao_convites")[0][0] == 0


@pytest.mark.parametrize("ator", [U_ADMIN_B, U_DESTACADO])
def test_ator_fora_do_tenant_recebe_403_antes_do_insert(env, ator) -> None:
    marco = convites_service.current_convites_marco()
    with _tenant(env, A) as db:
        with pytest.raises(HTTPException) as excinfo:
            convites_router.create_convite(
                consolidacao_id=K1,
                payload=convites_router.InviteRequest(responsavelId=U_CEL),
                db=db,
                current_user=CurrentUser(
                    app_user_id=str(ator),
                    clerk_user_id="sem-clerk",
                    igreja_id=str(A),
                    email="x@example.test",
                    nome="Fora",
                    roles=frozenset({"pastor"}),
                ),
                marco=marco,
            )
    assert excinfo.value.status_code == 403
    assert env.sql("select count(*) from consolidacao_convites")[0][0] == 0


def test_autoatribuicao_elegivel_aceita_e_inelegivel_422(env) -> None:
    own = _invite(env, U_CONSOL, K2, U_CONSOL)
    assert own.status_code == 200, own.text
    assert own.json()["status"] == "aceita"
    assert own.json()["autoatribuicao"] is True
    assert _responsavel(env, K2) == U_CONSOL
    assert _invite(env, U_CONSOL, K2, U_CONSOL).status_code == 409
    assert _invite(env, U_SEMPESSOA, K1, U_SEMPESSOA).status_code == 422


def test_recusa_expiracao_marco_conclusao_e_direta_a_para_a(env) -> None:
    pending = _invite(env, U_PASTOR, K1, U_CEL).json()
    refused = _answer(env, U_CEL, K1, pending["id"], False)
    assert refused.status_code == 200 and refused.json()["status"] == "recusada"
    assert _responsavel(env, K1) is None

    now = _db_now(env)
    env.key.ativo_desde = (now - dt.timedelta(hours=72)).isoformat()
    vencido = _insert_pending(env, K2, U_G12, now - dt.timedelta(hours=30))
    response = _answer(env, U_G12, K2, vencido, True)
    assert response.json()["status"] == "expirada"
    assert _row(env, vencido)[0] == "expirada" and _row(env, vencido)[1] is not None
    assert _responsavel(env, K2) is None

    antigo = _insert_pending(env, K2, U_G12, now - dt.timedelta(hours=100))
    assert _answer(env, U_G12, K2, antigo, True).json()["status"] == "obsoleta"
    assert _row(env, antigo)[0] == "obsoleta"
    assert _responsavel(env, K2) is None

    # Direta pelo BE novo com o MESMO responsável (A→A) encerra a pendência.
    env.sql("update consolidacoes set responsavel_id = :u where id = :k", {"u": U_CONSOL, "k": K2})
    convite = _invite(env, U_PASTOR, K2, U_G12).json()
    direct = _direct(env, U_PASTOR, K2, U_CONSOL)
    assert direct.status_code == 200
    assert direct.json() == {
        "status": "assigned",
        "consolidacaoId": str(K2),
        "responsavelId": str(U_CONSOL),
    }
    assert _row(env, convite["id"])[0] == "obsoleta"
    late = _answer(env, U_G12, K2, convite["id"], True)
    assert late.status_code == 200 and late.json()["status"] == "obsoleta"
    assert _responsavel(env, K2) == U_CONSOL

    # Conclusão pelo código atual com convite pendente: aceite não promove.
    convite = _invite(env, U_PASTOR, K2, U_G12).json()
    env.sql("update consolidacoes set concluida = true where id = :k", {"k": K2})
    assert _answer(env, U_G12, K2, convite["id"], True).json()["status"] == "obsoleta"
    assert _responsavel(env, K2) == U_CONSOL


def test_retorno_fecha_chave_e_reativacao_exige_marco_novo(env) -> None:
    convite = _invite(env, U_PASTOR, K1, U_CEL).json()
    # Retorno: o runbook registra o fechamento (hora do banco). Chave fecha.
    fechamento = _db_now(env)
    env.key.fechamento = fechamento.isoformat()
    assert _list(env, U_PASTOR).status_code == 404
    assert _answer(env, U_CEL, K1, convite["id"], True).status_code == 404
    # BE "antigo" (chave fechada): direta legada não toca a tabela de convites.
    assert _direct(env, U_PASTOR, K1, U_G12).status_code == 200
    assert _row(env, convite["id"])[0] == "atribuida"
    # Reativação com marco igual ao fechamento: recusada (continua 404).
    env.key.ativo_desde = fechamento.isoformat()
    assert _list(env, U_PASTOR).status_code == 404
    # Reativação válida: marco novo posterior ao fechamento.
    env.key.ativo_desde = (fechamento + dt.timedelta(microseconds=1)).isoformat()
    item = next(i for i in _list(env, U_PASTOR).json()["items"] if i["id"] == str(K1))
    assert item["convite"]["status"] == "obsoleta"
    assert _answer(env, U_CEL, K1, convite["id"], True).json()["status"] == "obsoleta"
    assert _responsavel(env, K1) == U_G12  # nada revivido
    novo = _invite(env, U_PASTOR, K1, U_CEL)
    assert novo.status_code == 200 and novo.json()["status"] == "atribuida"


def test_rls_isola_igrejas_e_authenticated_nao_apaga(env) -> None:
    convite = _invite(env, U_PASTOR, K1, U_CEL).json()
    with _tenant(env, B) as db:
        assert db.execute(text("select count(*) from consolidacao_convites")).scalar_one() == 0
    with _tenant(env, None) as db:
        assert db.execute(text("select count(*) from consolidacao_convites")).scalar_one() == 0
    with pytest.raises(DBAPIError) as excinfo:
        with _tenant(env, A) as db:
            db.execute(text("delete from consolidacao_convites"))
    assert excinfo.value.orig.pgcode == "42501"
    with pytest.raises(DBAPIError) as excinfo:
        with _tenant(env, B) as db:
            db.execute(
                text(
                    "insert into consolidacao_convites (igreja_id, consolidacao_id, responsavel_id, "
                    "atribuida_por, criada_em, prazo_aceite) values (:a, :k, :u, :u, now(), now() + interval '24 hours')"
                ),
                {"a": A, "k": K1, "u": U_CEL},
            )
    assert excinfo.value.orig.pgcode == "42501"
    with pytest.raises(DBAPIError):
        with _tenant(env, None) as db:
            db.execute(
                text(
                    "insert into consolidacao_convites (igreja_id, consolidacao_id, responsavel_id, "
                    "atribuida_por, criada_em, prazo_aceite) values (:a, :k, :u, :u, now(), now() + interval '24 hours')"
                ),
                {"a": A, "k": K1, "u": U_CEL},
            )
    assert _row(env, convite["id"])[0] == "atribuida"


def test_concorrencia_convites_e_aceite_contra_direta(env) -> None:
    clients = [_make_client(env.factory) for _ in range(2)]

    def invite(args):
        client, rid = args
        return client.post(
            f"/consolidacao/{K1}/convites",
            headers=_auth(U_PASTOR),
            json={"responsavelId": str(rid)},
        ).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        codes = list(pool.map(invite, zip(clients, (U_CEL, U_G12))))
    assert codes == [200, 200]
    assert env.sql(
        "select count(*) from consolidacao_convites where consolidacao_id = :k and status = 'atribuida'",
        {"k": K1},
    )[0][0] == 1

    pending = env.sql(
        "select id, responsavel_id from consolidacao_convites where consolidacao_id = :k and status = 'atribuida'",
        {"k": K1},
    )[0]

    def accept():
        return clients[0].post(
            f"/consolidacao/{K1}/convites/{pending[0]}/resposta",
            headers=_auth(pending[1]),
            json={"aceitar": True},
        ).status_code

    def direct():
        return clients[1].post(
            "/pipeline/assign-consolidador",
            headers=_auth(U_PASTOR),
            json={"consolidacaoId": str(K1), "responsavelId": str(U_CONSOL)},
        ).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(accept), pool.submit(direct)]
        assert [f.result() for f in futures] == [200, 200]
    final_status = _row(env, pending[0])[0]
    assert final_status in {"aceita", "obsoleta"}
    assert _responsavel(env, K1) == U_CONSOL  # a direta é sempre a última palavra
