"""Entrega de e-mail com transporte local, sem sessão, banco ou configuração local."""

import json

import httpx
import pytest

from app.config import Settings
from app.services.brevo import BrevoClient, BrevoError


RECIPIENTS = tuple(f"teste{i}@example.invalid" for i in range(5))


@pytest.fixture
def provider(monkeypatch):
    requests = []
    replies = []

    def handle(request):
        payload = json.loads(request.content)
        requests.append(payload)
        address = payload["to"][0]["email"]
        if address != address.strip():
            return httpx.Response(400)
        if replies:
            return replies.pop(0)
        return httpx.Response(201, json={"messageId": "simulado"})

    transport = httpx.MockTransport(handle)
    client = httpx.Client
    monkeypatch.setattr(
        httpx, "Client", lambda **kwargs: client(transport=transport, **kwargs)
    )
    return requests, replies


def mailer(mode="canary", recipients=",".join(RECIPIENTS)):
    return BrevoClient(Settings(
        _env_file=None,
        frontend_url="https://example.invalid",
        brevo_api_url="https://example.invalid",
        brevo_api_key="simulated",
        brevo_from_email="sistema@example.invalid",
        brevo_send_mode=mode,
        brevo_canary_recipients=recipients,
    ))


def deliver(client, kind, address):
    if kind == "invite":
        return client.send_invite(
            to_email=address, nome="Nome " * 20, activation_link="#simulado"
        )
    return client.send_password_reset(to_email=address, reset_link="#simulado")


@pytest.mark.parametrize("kind", ["invite", "reset"])
def test_five_recipients_are_membership_not_a_message_quota(provider, kind):
    requests, _ = provider
    client = mailer()
    for address in (*RECIPIENTS, RECIPIENTS[0]):
        assert deliver(client, kind, address) == "simulado"
    with pytest.raises(BrevoError):
        deliver(client, kind, "sexto@example.invalid")
    with pytest.raises(BrevoError):
        deliver(client, kind, "invalido")
    assert [p["to"][0]["email"] for p in requests] == [*RECIPIENTS, RECIPIENTS[0]]
    if kind == "invite":
        assert len(requests[0]["to"][0]["name"]) == 70


@pytest.mark.parametrize("mode,recipients", [
    ("off", ",".join(RECIPIENTS)),
    ("canary", ""),
    ("canary", RECIPIENTS[0] + ",invalido"),
])
def test_suppression_stops_before_provider(provider, mode, recipients):
    requests, _ = provider
    with pytest.raises(BrevoError):
        deliver(mailer(mode, recipients), "invite", RECIPIENTS[0])
    assert requests == []


@pytest.mark.parametrize("status,body", [(429, {}), (503, {}), (201, {})])
def test_provider_failure_has_no_automatic_retry(provider, status, body):
    requests, replies = provider
    replies.append(httpx.Response(status, json=body))
    client = mailer()
    with pytest.raises(BrevoError):
        deliver(client, "invite", RECIPIENTS[0])
    assert len(requests) == 1
    assert deliver(client, "invite", RECIPIENTS[0]) == "simulado"
    assert len(requests) == 2


@pytest.mark.parametrize("kind", ["invite", "reset"])
def test_authorized_recipient_has_no_outer_whitespace_in_payload(provider, kind):
    requests, _ = provider
    assert deliver(mailer(), kind, f" {RECIPIENTS[0]} ") == "simulado"
    assert requests[0]["to"][0]["email"] == RECIPIENTS[0]


def test_provider_timeout_does_not_trigger_second_send(monkeypatch):
    calls = []

    def timeout(request):
        calls.append(request)
        raise httpx.ReadTimeout("simulado", request=request)

    client = httpx.Client
    transport = httpx.MockTransport(timeout)
    monkeypatch.setattr(
        httpx, "Client", lambda **kwargs: client(transport=transport, **kwargs)
    )
    with pytest.raises(BrevoError, match="Falha ao enviar"):
        deliver(mailer(), "reset", RECIPIENTS[0])
    assert len(calls) == 1
