from datetime import UTC, datetime
from types import SimpleNamespace
from uuid import UUID

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.sql.elements import TextClause

from app import deps
from app.db.session import get_db
from app.routers import church as church_router
from app.routers.church import router
from app.services.clerk import ClerkAuthError, ClerkIdentity, get_clerk_client

TENANT = UUID(int=1)
OTHER = UUID(int=2)
PATH = "/igreja/cadastro"
PAYLOAD = {"enderecoInstitucional": "Praça do Sol", "horariosCulto": "Domingo, 10h"}


@pytest.fixture
def cadastro(monkeypatch):
    church = SimpleNamespace(status="ativa", dono_id=None, nome="Aurora", logo_path=None)
    user = SimpleNamespace(
        id=UUID(int=3), igreja_id=TENANT, igreja=church, status="ativo",
        password_changed_at=None, roles=[SimpleNamespace(papel="admin")],
        email="admin@example.invalid", nome="Ana", chat_nome=None,
    )
    state = SimpleNamespace(
        user=user, rows={TENANT: (None, None), OTHER: ("Outra praça", None)},
        commits=0, queries=[], missing=None, probe_error=None, write_authorized=True,
        church_institutional_cadastro_enabled=True,
    )

    def verify(token):
        if token != "valid":
            raise ClerkAuthError("invalid")
        return ClerkIdentity(clerk_user_id="synthetic", claims={"sub": "synthetic", "iat": 1})

    def execute(statement, params=None):
        if isinstance(statement, TextClause):
            if params is not None:
                assert params == {"tenant": state.user.igreja_id}
                return SimpleNamespace(scalar_one=lambda: state.write_authorized)
            if state.probe_error:
                raise state.probe_error
            return SimpleNamespace(scalar_one=lambda: state.missing is None)
        if statement.is_select and getattr(statement, "column_descriptions", [{}])[0].get("name") == "AppUser":
            return SimpleNamespace(scalar_one_or_none=lambda: state.user)
        params = statement.compile().params
        tenant = next(value for value in params.values() if isinstance(value, UUID))
        state.queries.append(tenant)
        if statement.is_update and tenant in state.rows:
            state.rows[tenant] = (params["endereco_institucional"], params["horarios_culto"])
        return SimpleNamespace(one_or_none=lambda: state.rows.get(tenant))

    def commit():
        state.commits += 1

    monkeypatch.setattr(church_router, "get_settings", lambda: state)
    monkeypatch.setattr(deps, "set_tenant_context", lambda *args: None)
    monkeypatch.setattr(deps, "mark_tenant_scoped", lambda *args, **kwargs: None)
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_db] = lambda: SimpleNamespace(execute=execute, commit=commit)
    app.dependency_overrides[get_clerk_client] = lambda: SimpleNamespace(verify_session_token=verify)
    return TestClient(app, headers={"Authorization": "Bearer valid"}), state


def test_contract_and_tenant_scope(cadastro):
    client, state = cadastro
    response = client.get(PATH + "/capabilities")
    assert response.status_code == 200
    assert response.json() == {"version": 1}
    assert not state.queries
    assert client.get(PATH).json() == dict.fromkeys(PAYLOAD)
    assert client.put(PATH, json={**PAYLOAD, "igreja_id": str(OTHER)}).status_code == 422
    assert client.put(PATH, json=PAYLOAD).json() == PAYLOAD
    assert client.get(PATH).json() == PAYLOAD
    assert state.rows[OTHER] == ("Outra praça", None)
    assert set(state.queries) == {TENANT}
    assert state.commits == 1


def test_session_account_and_role_are_rechecked(cadastro):
    client, state = cadastro
    assert client.get(PATH).status_code == 200
    assert client.get(PATH, headers={"Authorization": "Bearer invalid"}).status_code == 401
    state.user.roles = [SimpleNamespace(papel="pastor")]
    assert client.get(PATH + "/capabilities").status_code == 200
    assert client.get(PATH).status_code == 403
    assert client.put(PATH, json=PAYLOAD).status_code == 403
    state.user.status = "revogado"
    assert client.get(PATH + "/capabilities").status_code == 403
    state.user = None
    assert client.get(PATH).status_code == 403
    assert state.commits == 0


def test_old_session_and_missing_own_row_do_not_access_another_church(cadastro):
    client, state = cadastro
    state.user.password_changed_at = datetime(2026, 1, 1, tzinfo=UTC)
    assert client.get(PATH).status_code == 401
    assert not state.queries
    state.user.password_changed_at = None
    state.rows.pop(TENANT)
    assert client.get(PATH).status_code == 404
    assert client.put(PATH, json=PAYLOAD).status_code == 404
    assert state.rows[OTHER] == ("Outra praça", None)
    assert state.commits == 0


@pytest.mark.parametrize("value", ["x" * 401, "🌻" * 201, 42])
def test_invalid_fields_do_not_write(cadastro, value):
    client, state = cadastro
    assert client.put(PATH, json={**PAYLOAD, "enderecoInstitucional": value}).status_code == 422
    assert not state.queries
    assert state.commits == 0


@pytest.mark.parametrize("missing", ["colunas", "leitura", "escrita"])
def test_unavailable_storage_does_not_activate_legacy_fallback(cadastro, missing):
    client, state = cadastro
    state.missing = missing
    capability = client.get(PATH + "/capabilities")
    assert capability.status_code == 503
    assert "version" not in capability.json()
    assert client.get(PATH).status_code == 503
    assert client.put(PATH, json=PAYLOAD).status_code == 503
    assert not state.queries
    assert state.commits == 0


def test_unrelated_storage_error_is_not_mapped_to_unavailable(cadastro):
    client, state = cadastro
    state.probe_error = RuntimeError("falha simulada fora do contrato")
    with pytest.raises(RuntimeError, match="fora do contrato"):
        client.get(PATH + "/capabilities")



def test_put_revalidates_authority_before_writing(cadastro):
    client, state = cadastro
    state.write_authorized = False
    assert client.put(PATH, json=PAYLOAD).status_code == 403
    assert not state.queries
    assert state.commits == 0


def test_closed_gate_keeps_legacy_fallback_even_when_schema_exists(cadastro):
    client, state = cadastro
    state.church_institutional_cadastro_enabled = False
    state.probe_error = AssertionError("chave fechada deve preceder sondagem do esquema")
    assert client.get(PATH + "/capabilities").status_code == 404
    assert client.get(PATH).status_code == 404
    assert client.put(PATH, json=PAYLOAD).status_code == 404
    assert not state.queries
    assert state.commits == 0
