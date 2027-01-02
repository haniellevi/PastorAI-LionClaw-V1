"""Contrato local do rollout, sem conexão ao banco."""
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest
from app.config import Settings
from app.db.session import get_db
from app.deps import CurrentUser, get_current_user, require_central
from app.routers import cell_requests
from app.routers import pedidos_lideranca as pedidos
from fastapi import FastAPI
from fastapi.testclient import TestClient


@pytest.mark.parametrize(("antiga", "nova", "schema", "status"), [
    (False, False, True, 404), (True, False, True, 404),
    (False, True, True, 200), (True, True, True, 200),
    (False, True, False, 503), (True, True, False, 503),
])
def test_chaves_independentes_em_http(monkeypatch, antiga, nova, schema, status):
    settings = SimpleNamespace(celulas_requests_enabled=antiga,
                               celulas_pedidos_lideranca_enabled=nova)
    monkeypatch.setattr(pedidos, "get_settings", lambda: settings)
    monkeypatch.setattr(cell_requests, "get_settings", lambda: settings)
    db = Mock()
    db.execute.return_value.first.return_value = SimpleNamespace(pessoa_id=None)
    db.execute.return_value.scalar.return_value = schema
    db.execute.return_value.mappings.return_value = []
    user = CurrentUser(str(uuid4()), "ficticio", str(uuid4()), "a@example.invalid", "Pessoa",
                       roles=frozenset({"pastor"}))
    api = FastAPI()

    @api.post("/legado")
    def legado():
        cell_requests._require_requests_enabled()

    api.include_router(pedidos.router)
    api.dependency_overrides.update({
        get_db: lambda: db, get_current_user: lambda: user, require_central: lambda: user,
    })
    http = TestClient(api)
    base = "/pedidos-lideranca"
    assert http.post("/legado").status_code == (200 if antiga else 503)
    for path in ("/capacidade", ""):
        resposta = http.get(base + path)
        assert resposta.status_code == status
        if status != 200:
            assert resposta.json() == {"detail": pedidos.INDISPONIVEL}
    if status != 200:
        resposta = http.post(base, json={
            "id": str(uuid4()), "pessoa_id": str(uuid4()), "nome": "Célula fictícia",
            "bairro": "Bairro fictício", "cobertura": "Equipe fictícia",
        })
        assert resposta.status_code == status
        assert http.post(f"{base}/{uuid4()}/aprovar").status_code == status
        db.commit.assert_not_called()
    if not nova:
        assert http.get(base + "/meus").status_code == 404
        db.execute.assert_not_called()
    else:
        settings.celulas_pedidos_lideranca_enabled = False
        assert http.get(base + "/capacidade").status_code == 404
        assert http.post("/legado").status_code == (200 if antiga else 503)


def test_nova_chave_ausente_fica_fechada_com_antiga_aberta():
    settings = Settings.model_construct(celulas_requests_enabled=True)
    assert settings.celulas_pedidos_lideranca_enabled is False
