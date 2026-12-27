from types import SimpleNamespace
from uuid import UUID

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.db.session import get_db
from app.deps import get_current_user
from app.routers.church_ai_usage import router


def test_usage_follows_current_church_and_role():
    church_a, church_b = UUID(int=1), UUID(int=2)
    read_tenants = []

    def execute(statement):
        tenant, = [value for value in statement.compile().params.values() if isinstance(value, UUID)]
        read_tenants.append(tenant)
        assert "custo" not in str(statement)
        return SimpleNamespace(one=lambda: (tenant.int, 10, 20))

    current = SimpleNamespace(igreja_id=str(church_a), has_any_role=lambda roles: roles == ["admin"])
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_current_user] = lambda: current
    app.dependency_overrides[get_db] = lambda: SimpleNamespace(execute=execute)
    with TestClient(app) as client:
        path = "/igreja/uso-ia"
        first = client.get(path, headers={"X-Igreja-Id": str(church_a)}, params={"igreja_id": str(church_b)})
        assert first.headers["cache-control"] == "private, no-store"
        assert first.json() == {"registros": 1, "tokensEntrada": 10, "tokensSaida": 20}
        current.igreja_id = str(church_b)
        assert client.get(path, headers={"X-Igreja-Id": str(church_a)}).status_code == 403
        assert client.get(path, headers={"X-Igreja-Id": str(church_b)}).json()["registros"] == 2
        current.has_any_role = lambda roles: False
        assert client.get(path, headers={"X-Igreja-Id": str(church_b)}).status_code == 403
    assert read_tenants == [church_a, church_b]
