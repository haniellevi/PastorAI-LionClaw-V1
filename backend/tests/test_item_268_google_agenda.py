"""Local contract checks. The session and provider never leave this process."""

from types import SimpleNamespace
from unittest.mock import Mock
from uuid import UUID

import pytest
from fastapi import HTTPException

from app.routers import calendar
from app.services.google_oauth import GoogleOAuthClient, GoogleOAuthError


TENANT = UUID(int=1)
OTHER = UUID(int=2)
USER = SimpleNamespace(igreja_id=str(TENANT), app_user_id=str(UUID(int=3)))


def test_default_origin_blocks_before_provider(monkeypatch):
    monkeypatch.setattr(
        calendar, "get_settings",
        lambda: SimpleNamespace(calendar_oauth_return_origin_allowlist=frozenset()),
    )
    db, provider = Mock(), Mock()
    with pytest.raises(HTTPException) as error:
        calendar.connect(None, SimpleNamespace(headers={}), db, USER, provider)
    assert error.value.status_code == 400
    assert not db.mock_calls
    assert not provider.mock_calls


def test_missing_oauth_configuration_fails_before_persistence(monkeypatch):
    origin = "https://panel.example.test"
    monkeypatch.setattr(
        calendar, "get_settings",
        lambda: SimpleNamespace(
            calendar_oauth_return_origin_allowlist={origin}, cors_origins=[origin]
        ),
    )
    provider = GoogleOAuthClient(settings=SimpleNamespace(
        google_oauth_client_id="", google_oauth_client_secret="",
        google_oauth_redirect_uri="",
    ))
    db = Mock()
    with pytest.raises(HTTPException) as error:
        calendar.connect(None, SimpleNamespace(headers={"origin": origin}), db, USER, provider)
    assert error.value.status_code == 503
    assert not db.mock_calls


def test_foreign_flow_rejected_before_provider():
    db, provider = Mock(), Mock()
    flow = SimpleNamespace(igreja_id=OTHER, app_user_id=UUID(USER.app_user_id))
    db.execute.return_value.scalar_one_or_none.return_value = flow
    with pytest.raises(HTTPException):
        calendar.finish_connection(SimpleNamespace(flowSecret="fixture"), Mock(), db, USER, provider)
    assert flow.finish_result == "failed"
    assert not provider.mock_calls


def test_preview_provider_failure_on_authenticated_tenant(monkeypatch):
    db, provider = Mock(), Mock()
    db.execute.return_value.scalar_one_or_none.side_effect = [
        SimpleNamespace(id=TENANT),
        SimpleNamespace(refresh_token_encrypted="fixture", google_calendar_id="fixture"),
    ]
    monkeypatch.setattr(calendar, "_valid_access_token", lambda *_: "fixture")
    provider.list_events.side_effect = GoogleOAuthError("simulated failure")
    with pytest.raises(HTTPException) as error:
        calendar.import_preview(None, None, db, USER, provider)
    assert error.value.status_code == 502
    queries = [call.args[0] for call in db.execute.call_args_list]
    assert [list(query.compile().params.values()) for query in queries] == [[TENANT], [TENANT]]
    assert "calendar_sync.igreja_id" in str(queries[1])
    db.add.assert_not_called()
    db.commit.assert_not_called()


def test_google_routes_are_gated_and_recipients_are_independent(monkeypatch):
    monkeypatch.setattr(calendar, "get_settings", lambda: SimpleNamespace(google_calendar_import_enabled=False))
    with pytest.raises(HTTPException) as error:
        calendar.require_google_calendar_enabled()
    assert error.value.status_code == 503
    for route in calendar.router.routes:
        dependencies = [dependency.call for dependency in route.dependant.dependencies]
        assert (calendar.require_google_calendar_enabled in dependencies) == (
            not route.path.startswith("/calendar/recipients")
        )


def test_consent_requests_only_read_access():
    from urllib.parse import parse_qs, urlsplit

    provider = GoogleOAuthClient(settings=SimpleNamespace(
        google_oauth_client_id="fixture",
        google_oauth_client_secret="fixture",
        google_oauth_redirect_uri="https://api.example.invalid/callback",
        google_oauth_auth_url="https://provider.example.invalid/authorize",
    ))
    query = parse_qs(urlsplit(provider.build_consent_url(
        state="fixture", code_challenge="fixture"
    )).query)
    assert set(query["scope"][0].split()) == {
        "openid", "email", "https://www.googleapis.com/auth/calendar.readonly",
    }
    assert query.get("include_granted_scopes") != ["true"]


def test_repeat_import_skips_persisted_google_event(monkeypatch):
    from datetime import date

    db, provider = Mock(), Mock()
    stored = []
    db.add.side_effect = stored.append
    db.execute.return_value.scalars.return_value.all.side_effect = (
        lambda: [event.google_event_id for event in stored]
    )
    db.refresh.side_effect = lambda event: setattr(event, "id", UUID(int=4))
    sync = SimpleNamespace(
        google_calendar_id="fixture", refresh_token_encrypted="fixture"
    )
    monkeypatch.setattr(calendar, "_locked_sync_for", lambda *_: sync)
    monkeypatch.setattr(calendar, "_valid_access_token", lambda *_: "fixture")
    monkeypatch.setattr(calendar, "_selection_version", lambda *_: None)
    provider.list_events.return_value = [
        {"googleEventId": "fixture-event", "data": date(2030, 1, 1).isoformat()}
    ] * 2
    first = calendar.import_events(None, None, db, USER, provider)
    second = calendar.import_events(None, None, db, USER, provider)
    assert (first.created, first.skipped) == (1, 1)
    assert (second.created, second.skipped) == (0, 2)
    assert stored[0].igreja_id == TENANT
    assert stored[0].status == "a_confirmar"


def test_revoked_refresh_requires_reconnection(monkeypatch):
    from app.services.google_oauth import GoogleAuthorizationExpired

    db, provider = Mock(), Mock()
    sync = SimpleNamespace(access_token_encrypted=None, refresh_token_encrypted="fixture")
    monkeypatch.setattr(calendar, "decrypt_secret", lambda _: "fixture")
    provider.refresh_access_token.side_effect = GoogleAuthorizationExpired("Reconecte")
    with pytest.raises(HTTPException) as error:
        calendar._valid_access_token(db, sync, provider)
    assert error.value.status_code == 409
    assert not db.mock_calls
