from app.services import assistant
from tests.conftest import make_app_user
from tests.test_assistant_router import _AUTH, _TENANT, _client, FakeAssistantSession


def test_panel_help_never_opens_provider_configuration(app, monkeypatch):
    def forbidden(*args):
        raise AssertionError("Ajuda local não consulta configuração externa")

    monkeypatch.setattr(assistant, "_active_credential", forbidden, raising=False)
    session = FakeAssistantSession(
        app_user=make_app_user(),
        roles=["membro"],
        role_permissions=[("membro", "dashboard")],
    )
    with _client(app, session) as client:
        response = client.post(
            "/assistant/local",
            json={"tenantId": _TENANT, "texto": "Envie uma mensagem"},
            headers=_AUTH,
        )
    assert response.status_code == 200
    assert response.json() == {
        "resposta": "Telas que você pode abrir: dashboard. A ajuda apenas orienta a navegação.",
        "telasSugeridas": ["dashboard"],
        "modo": "local",
    }
