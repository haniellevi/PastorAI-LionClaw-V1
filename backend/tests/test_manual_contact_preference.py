"""CAP-13: ordinary communication preferences with fictitious contacts."""

from datetime import datetime, timezone
from types import SimpleNamespace
from uuid import UUID

import pytest
from fastapi import HTTPException

from app.config import get_settings
from app.db.models import Conversation, Pessoa, WhatsappConnection
from app.deps import CurrentUser
from app.routers.conversations import (
    SendMediaRequest,
    SendMessageRequest,
    _respect_manual_contact_preference,
    send_media_message,
    send_message,
)


@pytest.mark.parametrize(
    ("optout", "consentimento", "version", "blocked"),
    [
        (False, True, "current", False),
        (True, True, "current", True),
        (None, None, None, True),
        (False, True, None, True),
        (False, False, "current", True),
        (False, True, "previous", True),
    ],
)
def test_manual_contact_preference(optout, consentimento, version, blocked):
    conversation = SimpleNamespace(igreja_id=UUID(int=1), pessoa_id=UUID(int=2))
    accepted = get_settings().agent_term_version if version == "current" else version

    class Session:
        def execute(self, _statement):
            return SimpleNamespace(one_or_none=lambda: (optout, consentimento, accepted))

    if blocked:
        with pytest.raises(HTTPException) as exc:
            _respect_manual_contact_preference(Session(), conversation)
        assert exc.value.status_code == 409
        assert "envio" in exc.value.detail.lower()
    else:
        _respect_manual_contact_preference(Session(), conversation)


def test_unlinked_conversation_requires_confirmed_consent():
    with pytest.raises(HTTPException) as exc:
        _respect_manual_contact_preference(None, SimpleNamespace(pessoa_id=None))
    assert exc.value.status_code == 409
    assert exc.value.detail == "Consentimento para envio não confirmado."


class AttendanceFixture:
    """Ordinary assigned conversation with in-memory persistence and delivery."""

    def __init__(self, optout):
        self.actor = CurrentUser(
            app_user_id=str(UUID(int=3)), clerk_user_id="fixture",
            igreja_id=str(UUID(int=1)), email="operator@example.invalid",
            nome="Atendente", roles=frozenset({"admin"}),
        )
        self.conv = SimpleNamespace(
            id=UUID(int=4), igreja_id=UUID(int=1), pessoa_id=UUID(int=2),
            telefone="00000000000", estado="humano", assumido_por=UUID(int=3),
            ultima_mensagem="Anterior", updated_at=None,
        )
        self.person = SimpleNamespace(optout=optout, consentimento=not optout)
        self.accepted_version = get_settings().agent_term_version
        self.messages = []
        self.deliveries = []
        self.commits = 0

    def execute(self, statement):
        entity = statement.column_descriptions[0]["entity"]
        if entity is Conversation:
            result = self.conv
        elif entity is Pessoa:
            return SimpleNamespace(one_or_none=lambda: (
                self.person.optout, self.person.consentimento, self.accepted_version,
            ))
        elif entity is WhatsappConnection:
            result = SimpleNamespace(status="online", instance="fixture")
        else:
            raise AssertionError("unexpected fixture query")
        return SimpleNamespace(scalar_one_or_none=lambda: result)

    def add(self, message):
        self.messages.append(message)

    def flush(self):
        for message in self.messages:
            message.id = UUID(int=5)
            message.tipo = message.tipo or "texto"
            message.criado_em = datetime(2026, 1, 1, tzinfo=timezone.utc)

    def refresh(self, _message):
        pass

    def commit(self):
        self.commits += 1

    def send_text(self, instance, phone, body, *, igreja_id):
        assert igreja_id == self.actor.igreja_id
        self.deliveries.append(body)
        return True

    def send_media(self, *_args, **_kwargs):
        raise AssertionError("no media delivery in this fixture")

    def upload(self, *_args, **_kwargs):
        raise AssertionError("no media storage in this fixture")


def test_manual_text_delivery_for_consented_contact():
    fixture = AttendanceFixture(False)
    settings = get_settings().model_copy(update={
        "allow_real_sends": True,
        "allow_whatsapp_manual_reply": True,
    })
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr("app.routers.conversations.get_settings", lambda: settings)
        out = send_message(
            str(fixture.conv.id), SendMessageRequest(texto="Olá"),
            db=fixture, current_user=fixture.actor, evolution=fixture,
        )
    assert fixture.deliveries == ["*Atendente:*\nOlá"]
    assert fixture.commits == 1
    assert len(fixture.messages) == 1
    assert fixture.conv.ultima_mensagem == out.texto == "Olá"
    assert out.autor == "humano"
    assert out.autorNome == "Atendente"
    assert fixture.person.optout is False
    assert fixture.person.consentimento is True


def test_consented_media_keeps_existing_closed_delivery_gate(monkeypatch):
    from app.routers import conversations

    fixture = AttendanceFixture(False)
    monkeypatch.setattr(conversations, "external_sends_allowed", lambda: False)
    with pytest.raises(HTTPException) as exc:
        send_media_message(
            str(fixture.conv.id), SendMediaRequest(mime="image/png", base64="Zm9v"),
            db=fixture, current_user=fixture.actor, evolution=fixture, storage=fixture,
        )
    assert exc.value.status_code == 503
    assert fixture.deliveries == fixture.messages == []
    assert fixture.commits == 0


@pytest.mark.parametrize("kind", ["text", "media"])
def test_manual_contact_optout_respected(kind):
    fixture = AttendanceFixture(True)
    with pytest.raises(HTTPException) as exc:
        if kind == "text":
            send_message(
                str(fixture.conv.id), SendMessageRequest(texto="Olá"),
                db=fixture, current_user=fixture.actor, evolution=fixture,
            )
        else:
            send_media_message(
                str(fixture.conv.id), SendMediaRequest(mime="image/png", base64="Zm9v"),
                db=fixture, current_user=fixture.actor, evolution=fixture, storage=fixture,
            )
    assert exc.value.status_code == 409
    assert "pediu para não receber mensagens" in exc.value.detail
    assert fixture.deliveries == fixture.messages == []
    assert fixture.commits == 0
    assert fixture.conv.ultima_mensagem == "Anterior"
    assert fixture.person.optout is True


@pytest.mark.parametrize("kind", ["text", "media"])
@pytest.mark.parametrize("condition", ["unlinked", "unknown_term", "unconfirmed"])
def test_manual_communication_without_confirmed_consent(kind, condition):
    fixture = AttendanceFixture(False)
    if condition == "unlinked":
        fixture.conv.pessoa_id = None
    elif condition == "unknown_term":
        fixture.accepted_version = None
    else:
        fixture.person.consentimento = False
    with pytest.raises(HTTPException) as exc:
        if kind == "text":
            send_message(
                str(fixture.conv.id), SendMessageRequest(texto="Olá"),
                db=fixture, current_user=fixture.actor, evolution=fixture,
            )
        else:
            send_media_message(
                str(fixture.conv.id), SendMediaRequest(mime="image/png", base64="Zm9v"),
                db=fixture, current_user=fixture.actor, evolution=fixture, storage=fixture,
            )
    assert exc.value.status_code == 409
    assert exc.value.detail == "Consentimento para envio não confirmado."
    assert fixture.deliveries == fixture.messages == []
    assert fixture.commits == 0
    assert fixture.conv.ultima_mensagem == "Anterior"
