from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.routers import personal_data_requests as routes


def test_real_app_mounts_single_capability_closed_by_default(monkeypatch):
    assert Settings.model_fields["personal_data_requests_enabled"].default is False
    app = create_app()
    app.dependency_overrides[routes.get_current_user] = object
    app.dependency_overrides[routes.get_db] = object

    def no_storage(_):
        raise AssertionError("capacidade fechada não consulta estrutura")

    monkeypatch.setattr(routes.registry, "schema_ready", no_storage)
    assert sum(route.path == "/pedidos-dados/capacidade" for route in app.routes) == 1
    client = TestClient(app)
    response = client.get("/pedidos-dados/capacidade")
    assert response.status_code == 200
    assert response.json() == {"disponivel": False, "titular": False, "admin": False}
    assert client.get("/pedidos-dados/admin").status_code == 404
