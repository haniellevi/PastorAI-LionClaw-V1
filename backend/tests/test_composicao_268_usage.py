from fastapi.testclient import TestClient
from app.db.session import get_db


def test_church_usage_is_mounted_and_requires_authentication(app):
    app.dependency_overrides[get_db] = lambda: None
    with TestClient(app) as client:
        response = client.get("/igreja/uso-ia")
    assert response.status_code == 401
