from types import SimpleNamespace
from uuid import uuid4

from app.routers import personal_data_requests as routes
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.exc import SQLAlchemyError


def test_closed_capability_and_routes_share_veto():
    app = FastAPI()
    app.include_router(routes.router)
    app.dependency_overrides[routes.get_current_user] = object
    app.dependency_overrides[routes.get_db] = object
    client = TestClient(app)
    assert client.get("/pedidos-dados/capacidade").json() == {
        "disponivel": False, "titular": False, "admin": False,
    }
    for method, path, payload in (
        ("POST", "/pedidos-dados", {"tipo": "apagar"}),
        ("GET", "/pedidos-dados/admin", None),
        ("GET", f"/pedidos-dados/{uuid4()}", None),
        ("PATCH", f"/pedidos-dados/admin/{uuid4()}", {"estado": "concluido"}),
    ):
        assert client.request(method, path, json=payload).status_code == 404


def test_held_session_is_rechecked_for_tenant_and_admin():
    user = SimpleNamespace(igreja_id=str(uuid4()), app_user_id=str(uuid4()), clerk_user_id="ficticio")
    person = uuid4()

    class Db:
        revoked = False
        role = None

        def execute(self, query):
            assert str(query).count("app_users.igreja_id") == 1
            assert "FOR UPDATE" in str(query)
            return self

        def one_or_none(self):
            return SimpleNamespace(status="revogado" if self.revoked else "ativo", pessoa_id=person)

        def scalar(self, query):
            if "user_roles" in str(query):
                assert "user_roles.igreja_id" in str(query)
                return self.role
            assert "pessoas.igreja_id" in str(query)
            return person

    db = Db()
    assert routes.registry.current_scope(db, user)["pessoa"] == person
    import pytest
    from fastapi import HTTPException

    with pytest.raises(HTTPException):
        routes.registry.current_scope(db, user, administrative=True)
    db.role = uuid4()
    assert routes.registry.current_scope(db, user, administrative=True) == {"igreja": routes.UUID(user.igreja_id)}
    db.revoked = True
    with pytest.raises(HTTPException):
        routes.registry.current_scope(db, user, administrative=True)


def test_commit_failure_never_returns_registry_receipt(monkeypatch):
    class Db:
        def commit(self):
            raise SQLAlchemyError("erro fictício")

        def rollback(self):
            self.rolled_back = True

    db = Db()
    app = FastAPI()
    app.include_router(routes.build_router(enabled=True))
    app.dependency_overrides[routes.get_current_user] = object
    app.dependency_overrides[routes.get_db] = lambda: db
    monkeypatch.setattr(routes.registry, "schema_ready", lambda _: True)
    monkeypatch.setattr(routes.registry, "current_scope", lambda *_, **__: {})
    monkeypatch.setattr(routes.registry, "register", lambda *_: {"protocolo": str(uuid4())})
    response = TestClient(app).post("/pedidos-dados", json={"tipo": "apagar"})
    assert response.status_code == 503
    assert "protocolo" not in response.json()
    assert db.rolled_back


def test_duplicate_uses_scoped_receipt_and_conclusion_only_changes_request():
    from datetime import UTC, datetime

    scope = {"igreja": uuid4(), "pessoa": uuid4()}
    protocol = uuid4()
    now = datetime.now(UTC)
    row = {
        "protocolo": protocol, "tipo": "apagar", "estado": "recebido",
        "registrado_em": now, "atualizado_em": now,
    }

    class Db:
        def execute(self, statement, binds):
            sql = str(statement)
            assert "public.pedido_dados_titular" in sql
            assert binds["igreja"] == scope["igreja"]
            if sql.lstrip().startswith("insert"):
                assert "on conflict (igreja_id, pessoa_id, tipo)" in sql
                assert binds["pessoa"] == scope["pessoa"]
                self.result = None
            elif sql.lstrip().startswith("update"):
                assert "set atualizado_em" in sql and "estado=:estado" in sql
                assert binds["protocolo"] == protocol
                self.result = {**row, "estado": binds["estado"]}
            else:
                assert "pessoa_id=:pessoa" in sql
                self.result = row
            return self

        def mappings(self):
            return self

        def one_or_none(self):
            return self.result

    db = Db()
    assert routes.registry.register(db, scope, "apagar").protocolo == protocol
    result = routes.registry.update_state(db, {"igreja": scope["igreja"]}, protocol, "concluido")
    assert result.estado == "concluido" and result.protocolo == protocol


def test_missing_profile_and_switched_session_do_not_reuse_access():
    import pytest
    from fastapi import HTTPException

    tenant, account = uuid4(), uuid4()
    user = SimpleNamespace(igreja_id=str(tenant), app_user_id=str(account), clerk_user_id="sessao-nova")

    class Db:
        def execute(self, statement):
            params = set(statement.compile().params.values())
            assert params == {tenant, account, "sessao-nova"}
            return self

        def one_or_none(self):
            return SimpleNamespace(status="ativo", pessoa_id=None)

    with pytest.raises(HTTPException) as denied:
        routes.registry.current_scope(Db(), user)
    assert denied.value.status_code == 403


def test_admin_list_keeps_protocol_when_profile_is_missing():
    from datetime import UTC, datetime

    tenant, protocol = uuid4(), uuid4()
    now = datetime.now(UTC)

    class Db:
        def execute(self, statement, binds):
            sql = str(statement)
            assert "left join public.pessoas" in sql
            assert "p.igreja_id=r.igreja_id" in sql
            assert "r.igreja_id=:igreja" in sql and binds["igreja"] == tenant
            return self

        def mappings(self):
            return [{"protocolo": protocol, "tipo": "apagar", "estado": "concluido",
                     "registrado_em": now, "atualizado_em": now, "nome": None}]

    result, = routes.registry.list_admin(Db(), {"igreja": tenant}, 50, 0)
    assert result.protocolo == protocol
    assert result.nome is None
    assert "pessoa_id" not in result.model_dump()
