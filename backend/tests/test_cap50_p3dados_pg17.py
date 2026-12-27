"""Run only inside the guarded p3positivo clone."""

import os
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event
from time import monotonic, sleep
from types import SimpleNamespace
from uuid import UUID

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, text
from sqlalchemy.orm import Session

from app.routers import personal_data_requests as routes
from app.services.clerk import ClerkIdentity, get_clerk_client

PATH = "/pedidos-dados"


def test_cap50_http():
    url = os.environ.get("RLS_TEST_DATABASE_URL")
    if not url:
        pytest.skip("guarded clone required")
    engine = create_engine(url)
    with engine.begin() as db:
        assert db.scalar(text("select current_database() like 'lab268_p3positivo_%'"))
        migrated = db.scalar(text("select to_regclass('public.pedido_dados_titular')")) is not None
        suffix = "" if migrated else "-sem-schema"
        offset = 0 if migrated else 100
        A, B = (UUID(int=n+offset) for n in (501, 502))
        db.execute(text("set local role service_role"))
        db.execute(text("insert into igrejas (id,nome) values (:a,'Aurora'),(:b,'Neblina')"), {"a": A, "b": B})
        for n, sub, tenant, holder, admin in (
            (511, "titular", A, True, False), (512, "vizinho", A, True, False),
            (513, "admin", A, False, True), (514, "outro", B, False, True),
        ):
            sub += suffix
            params = {"id": UUID(int=n+offset), "tenant": tenant, "sub": sub, "email": sub + "@example.invalid",
                      "person": UUID(int=n+20+offset) if holder else None, "phone": "5500" + str(n+offset) * 3}
            if holder:
                db.execute(text("""
                    insert into pessoas (id,igreja_id,nome,telefone,tipo)
                    values (:person,:tenant,'Ficha fictícia',:phone,'contato')
                """), params)
            db.execute(text("""
                insert into app_users (id,igreja_id,clerk_user_id,pessoa_id,nome,email,status)
                values (:id,:tenant,:sub,:person,'Conta fictícia',:email,'ativo')
            """), params)
            if admin:
                db.execute(text("insert into user_roles (igreja_id,user_id,papel) values (:tenant,:id,'admin')"), params)

    failed = False

    class ProbeSession(Session):
        def commit(self):
            if failed:
                from sqlalchemy.exc import SQLAlchemyError
                raise SQLAlchemyError("fixture abort before commit")
            return super().commit()

    def session():
        with ProbeSession(engine) as db:
            db.execute(text("set local role authenticated"))
            assert db.execute(text("""
                select current_user, rolsuper, rolbypassrls from pg_roles where rolname=current_user
            """)).one() == ("authenticated", False, False)
            yield db

    app = FastAPI()
    app.include_router(routes.build_router(enabled=True))
    app.dependency_overrides[routes.get_db] = session
    app.dependency_overrides[get_clerk_client] = lambda: SimpleNamespace(
        verify_session_token=lambda token: ClerkIdentity(
            clerk_user_id=token, claims={"sub": token, "iat": 1},
        )
    )
    client = TestClient(app)
    holder, neighbor, admin, other = ({"Authorization": "Bearer " + role + suffix} for role in
                                      ("titular", "vizinho", "admin", "outro"))
    if not migrated:
        assert client.get(PATH + "/capacidade", headers=holder).json() == {
            "disponivel": False, "titular": False, "admin": False,
        }
        assert client.get(PATH + "/admin", headers=admin).status_code == 404
        assert client.post(PATH, headers=holder, json={"tipo": "ver"}).status_code == 404
        return

    assert client.get(PATH + "/capacidade", headers=admin).json() == {
        "disponivel": True, "titular": False, "admin": True,
    }
    assert client.get(PATH + "/capacidade", headers=holder).json() == {
        "disponivel": True, "titular": True, "admin": False,
    }

    barrier = Barrier(2)

    def create(_):
        barrier.wait(timeout=5)
        result = client.post(PATH, headers=holder, json={"tipo": "ver"})
        assert result.status_code == 200, result.status_code
        return result.json()

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = pool.map(create, range(2))
    assert first == second
    protocol = UUID(first["protocolo"])
    assert protocol.version == 4
    assert set(first) == {"protocolo", "tipo", "estado", "registrado_em", "atualizado_em"}
    assert client.get(f"{PATH}/{protocol}", headers=neighbor).status_code == 404
    assert client.get(PATH + "/admin", headers=neighbor).status_code == 403
    assert client.get(PATH + "/admin", headers=other).json() == []
    assert client.patch(f"{PATH}/admin/{protocol}", headers=other, json={"estado": "concluido"}).status_code == 404
    assert client.get(PATH + "/admin", headers=admin).json() == [{**first, "nome": "Ficha fictícia"}]
    assert client.get(PATH + "/admin?inicio=1", headers=admin).json() == []

    failed = True
    assert client.patch(f"{PATH}/admin/{protocol}", headers=admin, json={"estado": "concluido"}).status_code == 503
    failed = False
    assert client.get(f"{PATH}/{protocol}", headers=holder).json() == first
    done = client.patch(f"{PATH}/admin/{protocol}", headers=admin, json={"estado": "concluido"}).json()
    assert done["estado"] == "concluido"
    assert client.patch(f"{PATH}/admin/{protocol}", headers=admin, json={"estado": "concluido"}).json() == done
    assert client.get(f"{PATH}/{protocol}", headers=holder).json() == done

    entered = Event()
    waiting_pid = None

    def observe_lock(conn, cursor, statement, parameters, context, many):
        nonlocal waiting_pid
        if "FROM app_users" in statement and "FOR UPDATE" in statement:
            waiting_pid = conn.connection.driver_connection.get_backend_pid()
            entered.set()

    with engine.begin() as revocation, ThreadPoolExecutor(max_workers=1) as pool:
        revocation.execute(text("set local role service_role"))
        revocation.execute(text("update app_users set status='revogado' where clerk_user_id='vizinho'"))
        event.listen(engine, "before_cursor_execute", observe_lock)
        attempt = pool.submit(client.post, PATH, headers=neighbor, json={"tipo": "apagar"})
        try:
            assert entered.wait(5)
            limit = monotonic() + 5
            with engine.connect() as observer:
                while not observer.scalar(text("select cardinality(pg_blocking_pids(:pid))"), {"pid": waiting_pid}):
                    assert monotonic() < limit
                    sleep(0.02)
        finally:
            revocation.commit()
            event.remove(engine, "before_cursor_execute", observe_lock)
        assert attempt.result(timeout=5).status_code == 403

    with engine.begin() as db:
        db.execute(text("set local role service_role"))
        person = UUID(int=531)
        assert db.execute(text("select nome, arquivada_em from pessoas where id=:p"), {"p": person}).one() == ("Ficha fictícia", None)
        db.execute(text("update pessoas set arquivada_em=now() where id=:p"), {"p": person})
    assert client.get(f"{PATH}/{protocol}", headers=holder).status_code == 403
    assert client.get(PATH + "/admin", headers=admin).json() == [{**done, "nome": None}]

    with engine.begin() as db:
        db.execute(text("set local role authenticated"))
        assert db.scalar(text("select count(protocolo) from pedido_dados_titular")) == 0
        db.execute(text("""
            select set_config('app.tenant_igreja_id', :tenant, true),
                   set_config('request.jwt.claims', '{"sub":"vizinho"}', true)
        """), {"tenant": str(A)})
        assert db.scalar(text("select count(protocolo) from pedido_dados_titular")) == 0
        assert db.execute(text("""
            select relforcerowsecurity, has_table_privilege('authenticated', oid, 'SELECT'),
                   has_column_privilege('authenticated', oid, 'pessoa_id', 'UPDATE'),
                   has_any_column_privilege('service_role', oid, 'SELECT')
            from pg_class where oid='public.pedido_dados_titular'::regclass
        """)).one() == (True, False, False, False)
