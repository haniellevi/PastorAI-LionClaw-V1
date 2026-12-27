from app.config import Settings


def test_resposta_exige_chave_propria_e_veto_geral():
    assert not Settings(_env_file=None, allow_real_sends=True).whatsapp_manual_reply_enabled
    assert not Settings(_env_file=None, allow_whatsapp_manual_reply=True).whatsapp_manual_reply_enabled
    settings = Settings(_env_file=None, allow_real_sends=True, allow_whatsapp_manual_reply=True)
    assert settings.whatsapp_manual_reply_enabled
    assert not settings.whatsapp_connection_enabled


def test_texto_fechado_nao_chama_transporte(monkeypatch):
    import pytest
    from app.routers import conversations
    from fastapi import HTTPException

    from tests.test_manual_contact_preference import AttendanceFixture

    fixture = AttendanceFixture(False)
    settings = conversations.get_settings().model_copy(update={"allow_whatsapp_manual_reply": False})
    monkeypatch.setattr(conversations, "get_settings", lambda: settings)
    with pytest.raises(HTTPException) as rejected:
        conversations.send_message(
            str(fixture.conv.id), conversations.SendMessageRequest(texto="Resposta fictícia"),
            db=fixture, current_user=fixture.actor, evolution=fixture,
        )
    assert rejected.value.status_code == 503
    assert fixture.deliveries == fixture.messages == []


def test_texto_aberto_mantem_autorizacao_e_entrega(monkeypatch):
    from app.routers import conversations

    from tests.test_manual_contact_preference import (
        test_manual_text_delivery_for_consented_contact,
    )

    settings = conversations.get_settings().model_copy(update={
        "allow_real_sends": True, "allow_whatsapp_manual_reply": True,
    })
    monkeypatch.setattr(conversations, "get_settings", lambda: settings)
    test_manual_text_delivery_for_consented_contact()


def test_midias_fechadas_nao_fazem_upload(monkeypatch):
    import pytest
    from app.routers import conversations
    from fastapi import HTTPException

    from tests.test_manual_contact_preference import AttendanceFixture

    fixture = AttendanceFixture(False)
    settings = conversations.get_settings().model_copy(update={
        "allow_real_sends": True, "allow_whatsapp_manual_reply": False,
    })
    monkeypatch.setattr(conversations, "get_settings", lambda: settings)
    monkeypatch.setattr(conversations, "external_sends_allowed", lambda: True)
    for mime in ("image/png", "audio/ogg"):
        with pytest.raises(HTTPException) as rejected:
            conversations.send_media_message(
                str(fixture.conv.id), conversations.SendMediaRequest(mime=mime, base64="eA=="),
                db=fixture, current_user=fixture.actor, evolution=fixture, storage=fixture,
            )
        assert rejected.value.status_code == 503
    assert fixture.deliveries == fixture.messages == []
    assert fixture.commits == 0


def test_texto_aberto_recusa_conversa_de_outra_igreja_ou_outro_titular(monkeypatch):
    from uuid import UUID

    import pytest
    from app.routers import conversations
    from fastapi import HTTPException

    from tests.test_manual_contact_preference import AttendanceFixture

    settings = conversations.get_settings().model_copy(update={
        "allow_real_sends": True, "allow_whatsapp_manual_reply": True,
    })
    monkeypatch.setattr(conversations, "get_settings", lambda: settings)
    for field, expected in (("igreja_id", 404), ("assumido_por", 409)):
        fixture = AttendanceFixture(False)
        setattr(fixture.conv, field, UUID(int=9))
        with pytest.raises(HTTPException) as rejected:
            conversations.send_message(
                str(fixture.conv.id), conversations.SendMessageRequest(texto="Resposta fictícia"),
                db=fixture, current_user=fixture.actor, evolution=fixture,
            )
        assert rejected.value.status_code == expected
        assert fixture.deliveries == fixture.messages == []


def test_falha_do_provedor_nao_registra_midia_enviada(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import Mock

    import pytest
    from app.routers import conversations
    from app.services.evolution import EvolutionError
    from fastapi import HTTPException

    from tests.test_manual_contact_preference import AttendanceFixture

    fixture = AttendanceFixture(False)
    settings = SimpleNamespace(
        allow_whatsapp_manual_reply=True,
        agent_term_version=fixture.accepted_version,
        whatsapp_destino=lambda _church, phone: phone,
    )
    monkeypatch.setattr(conversations, "get_settings", lambda: settings)
    monkeypatch.setattr(conversations, "external_sends_allowed", lambda: True)
    for mime, kind in (("image/png", "image"), ("audio/ogg", "audio")):
        storage = Mock()
        provider = Mock()
        provider.send_media.side_effect = EvolutionError("Falha fictícia")
        with pytest.raises(HTTPException) as rejected:
            conversations.send_media_message(
                str(fixture.conv.id), conversations.SendMediaRequest(mime=mime, base64="eA=="),
                db=fixture, current_user=fixture.actor, evolution=provider, storage=storage,
            )
        assert rejected.value.status_code == 502
        storage.upload.assert_called_once()
        assert provider.send_media.call_args.kwargs["mediatype"] == kind
    assert fixture.messages == []
    assert fixture.commits == 0
