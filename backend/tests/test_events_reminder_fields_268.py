"""CAP-43 (item 268) — gravação e leitura de publicoAlvo e antecedenciaHoras em /events.

Testes offline focados (sem DDL, sem serviços reais, dados fictícios) validando:
  - criação (POST /events) e leitura (GET /events, GET /events/{id}) de
    publicoAlvo, antecedenciaHoras e derivação de notificarEm;
  - edição parcial (PUT /events/{id}) preservando campos ausentes e permitindo
    limpeza explícita com null/[];
  - validação de domínio (allowlist coletiva, teto bruto, inteiros, faixa);
  - permissões por papel (pastor/admin permitidos; demais bloqueados com 403);
  - isolamento por tenant (igreja_id fixo do usuário autenticado e no WHERE);
  - ausência de efeitos colaterais de envio (WhatsApp/Evolution, cron, Google).
"""

from __future__ import annotations

import datetime as dt
import uuid
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.db.models import AppUser, Event
from app.db.session import get_db
from app.services.clerk import get_clerk_client
from tests.conftest import FakeClerk, make_app_user

_AUTH = {"Authorization": "Bearer good"}
_IGREJA_ID = "00000000-0000-0000-0000-000000000001"
_OUTRA_IGREJA_ID = "00000000-0000-0000-0000-000000000099"
_EID = "00000000-0000-0000-0000-000000000268"


class _Result:
    def __init__(self, *, scalar=None, scalars=None) -> None:
        self._scalar = scalar
        self._scalars = list(scalars or [])

    def scalar_one(self):
        return self._scalar

    def scalar_one_or_none(self):
        return self._scalar

    def scalars(self):
        return SimpleNamespace(all=lambda: list(self._scalars))


class _FakeSession:
    def __init__(self, *, roles: list[str], event=None, events=None) -> None:
        self.app_user = make_app_user()
        self.roles = list(roles)
        self.event = event
        self.events = list(events if events is not None else ([event] if event else []))
        self.added: list[object] = []
        self.committed = False
        self.event_statements: list[object] = []

    def execute(self, statement, params=None) -> _Result:
        sql_lower = str(statement).lower()
        if "count(" in sql_lower:
            self.event_statements.append(statement)
            return _Result(scalar=len(self.events))

        descs = list(getattr(statement, "column_descriptions", []) or [])
        ent = descs[0].get("entity") if descs else None
        if ent is AppUser:
            return _Result(scalar=self.app_user)
        if ent is Event:
            self.event_statements.append(statement)
            return _Result(scalar=self.event, scalars=self.events)
        return _Result(scalars=self.roles)

    def add(self, obj: object) -> None:
        if getattr(obj, "id", None) is None:
            setattr(obj, "id", uuid.UUID(_EID))
        self.added.append(obj)

    def flush(self) -> None:
        pass

    def refresh(self, obj: object) -> None:
        pass

    def commit(self) -> None:
        self.committed = True

    def close(self) -> None:  # pragma: no cover
        pass


def _make_event(**overrides) -> SimpleNamespace:
    base = dict(
        id=uuid.UUID(_EID),
        igreja_id=uuid.UUID(_IGREJA_ID),
        titulo="Culto de domingo",
        data=dt.date(2026, 11, 1),
        hora="19:30",
        descricao="Traga a família",
        google_event_id=None,
        status="confirmado",
        tipo="culto",
        origem="manual",
        recorrencia="pontual",
        confirmado_em=None,
        confirmado_por=None,
        publico_alvo=None,
        antecedencia_horas=None,
        mensagem_confirmacao=None,
        notificar_em=None,
        notificacao_enviada_em=None,
        notificado_em=None,
        canal=None,
    )
    base.update(overrides)
    return SimpleNamespace(**base)


def _client(app, session: _FakeSession) -> TestClient:
    app.dependency_overrides[get_db] = lambda: session
    app.dependency_overrides[get_clerk_client] = lambda: FakeClerk()
    return TestClient(app)


def _where_sql(statement: object) -> str:
    where = getattr(statement, "whereclause", None)
    return str(where) if where is not None else ""


# ---- POST /events ----------------------------------------------------------
def test_create_persists_publico_and_antecedencia_and_returns_derived_instant(app, monkeypatch) -> None:
    evolution_calls: list = []
    notify_calls: list = []
    google_calls: list = []

    monkeypatch.setattr(
        "app.services.evolution.EvolutionClient.send_text",
        lambda self, *args, **kwargs: evolution_calls.append((args, kwargs)),
    )
    monkeypatch.setattr(
        "app.routers.events.notify_event_confirmed",
        lambda db, event: notify_calls.append(event),
    )
    monkeypatch.setattr(
        "app.services.google_calendar.GoogleCalendarClient.create_event",
        lambda self, **kwargs: google_calls.append(kwargs),
    )

    session = _FakeSession(roles=["pastor"])
    resp = _client(app, session).post(
        "/events",
        headers=_AUTH,
        json={
            "titulo": "Encontro de líderes",
            "data": "2026-11-01",
            "hora": "19:30",
            "tipo": "reuniao",
            "publicoAlvo": ["lideres_celula", "pastores"],
            "antecedenciaHoras": 24,
        },
    )

    assert resp.status_code == 200
    body = resp.json()
    assert body["publicoAlvo"] == ["lideres_celula", "pastores"]
    assert body["antecedenciaHoras"] == 24
    assert body["notificarEm"] == "2026-10-31T19:30:00-03:00"
    assert body["notificacaoEnviadaEm"] is None
    assert body["canal"] == "whatsapp"

    created = session.added[0]
    assert isinstance(created, Event)
    assert created.publico_alvo == ["lideres_celula", "pastores"]
    assert created.antecedencia_horas == 24
    assert created.notificar_em == dt.datetime.fromisoformat("2026-10-31T19:30:00-03:00")
    assert created.canal == "whatsapp"
    assert session.committed is True
    assert evolution_calls == []
    assert notify_calls == []
    assert google_calls == []


def test_create_normalizes_empty_publico_and_omitted_reminder_to_null(app) -> None:
    session = _FakeSession(roles=["pastor"])
    resp = _client(app, session).post(
        "/events",
        headers=_AUTH,
        json={
            "titulo": "Culto simples",
            "data": "2026-11-01",
            "publicoAlvo": [],
            "antecedenciaHoras": None,
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["publicoAlvo"] is None
    assert body["antecedenciaHoras"] is None
    assert body["notificarEm"] is None
    assert body["canal"] is None


def test_create_dedups_publico_preserving_order_and_derives_without_hora(app) -> None:
    session = _FakeSession(roles=["admin"])
    resp = _client(app, session).post(
        "/events",
        headers=_AUTH,
        json={
            "titulo": "Jejum da igreja",
            "data": "2026-11-01",
            "publicoAlvo": ["pastores", "pastores", "g12_pastoral"],
            "antecedenciaHoras": 24,
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["publicoAlvo"] == ["pastores", "g12_pastoral"]
    assert body["antecedenciaHoras"] == 24
    # Sem hora explícita, _event_start_dt assume 00:00 em America/Sao_Paulo.
    assert body["notificarEm"] == "2026-10-31T00:00:00-03:00"


def test_create_allows_zero_antecedencia_same_day(app) -> None:
    session = _FakeSession(roles=["pastor"])
    resp = _client(app, session).post(
        "/events",
        headers=_AUTH,
        json={
            "titulo": "Vigília",
            "data": "2026-11-01",
            "hora": "21:00",
            "publicoAlvo": ["toda_igreja"],
            "antecedenciaHoras": 0,
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["antecedenciaHoras"] == 0
    assert body["notificarEm"] == "2026-11-01T21:00:00-03:00"


# ---- GET /events e GET /events/{id} ----------------------------------------
def test_list_and_get_return_persisted_publico_and_antecedencia(app) -> None:
    notificar = dt.datetime(
        2026, 10, 31, 19, 30, tzinfo=dt.timezone(dt.timedelta(hours=-3))
    )
    event = _make_event(
        publico_alvo=["toda_igreja"],
        antecedencia_horas=24,
        notificar_em=notificar,
        canal="whatsapp",
    )
    session = _FakeSession(roles=["membro"], event=event, events=[event])
    client = _client(app, session)

    list_resp = client.get("/events", headers=_AUTH)
    assert list_resp.status_code == 200
    item = list_resp.json()["items"][0]
    assert item["publicoAlvo"] == ["toda_igreja"]
    assert item["antecedenciaHoras"] == 24
    assert item["notificarEm"] == "2026-10-31T19:30:00-03:00"

    get_resp = client.get(f"/events/{_EID}", headers=_AUTH)
    assert get_resp.status_code == 200
    detail = get_resp.json()
    assert detail["publicoAlvo"] == ["toda_igreja"]
    assert detail["antecedenciaHoras"] == 24
    assert detail["notificarEm"] == "2026-10-31T19:30:00-03:00"

    # Leitura por membro filtra tenant e oculta rascunhos a_confirmar.
    for stmt in session.event_statements:
        where = _where_sql(stmt)
        assert "events.igreja_id" in where
        assert "events.status != :status_1" in where


# ---- PUT /events/{id} (edição parcial e preservação) -----------------------
def test_put_omitted_reminder_fields_are_preserved(app) -> None:
    notificar = dt.datetime(
        2026, 10, 31, 19, 30, tzinfo=dt.timezone(dt.timedelta(hours=-3))
    )
    enviada = dt.datetime(2026, 10, 31, 19, 31, tzinfo=dt.timezone.utc)
    event = _make_event(
        publico_alvo=["pastores", "g12_pastoral"],
        antecedencia_horas=24,
        notificar_em=notificar,
        notificacao_enviada_em=enviada,
        mensagem_confirmacao="Texto salvo",
        canal="whatsapp",
    )
    session = _FakeSession(roles=["pastor"], event=event)
    resp = _client(app, session).put(
        f"/events/{_EID}",
        headers=_AUTH,
        json={"titulo": "Culto atualizado"},
    )

    assert resp.status_code == 200
    body = resp.json()
    assert body["titulo"] == "Culto atualizado"
    assert body["publicoAlvo"] == ["pastores", "g12_pastoral"]
    assert body["antecedenciaHoras"] == 24
    assert body["notificarEm"] == "2026-10-31T19:30:00-03:00"
    assert event.notificacao_enviada_em == enviada
    assert event.mensagem_confirmacao == "Texto salvo"
    assert event.canal == "whatsapp"


def test_put_updates_only_publico_preserving_antecedencia_and_notificar_em(app) -> None:
    notificar = dt.datetime(
        2026, 10, 31, 19, 30, tzinfo=dt.timezone(dt.timedelta(hours=-3))
    )
    event = _make_event(
        publico_alvo=["pastores"],
        antecedencia_horas=24,
        notificar_em=notificar,
        canal="whatsapp",
    )
    session = _FakeSession(roles=["pastor"], event=event)
    resp = _client(app, session).put(
        f"/events/{_EID}",
        headers=_AUTH,
        json={"publicoAlvo": ["lideres_celula"]},
    )

    assert resp.status_code == 200
    assert event.publico_alvo == ["lideres_celula"]
    assert event.antecedencia_horas == 24
    assert event.notificar_em == notificar


def test_put_clears_publico_with_empty_list_or_null(app) -> None:
    event = _make_event(publico_alvo=["pastores"], antecedencia_horas=24)
    session = _FakeSession(roles=["pastor"], event=event)
    client = _client(app, session)

    resp = client.put(f"/events/{_EID}", headers=_AUTH, json={"publicoAlvo": []})
    assert resp.status_code == 200
    assert resp.json()["publicoAlvo"] is None
    assert event.publico_alvo is None
    assert event.antecedencia_horas == 24

    event.publico_alvo = ["toda_igreja"]
    resp2 = client.put(f"/events/{_EID}", headers=_AUTH, json={"publicoAlvo": None})
    assert resp2.status_code == 200
    assert resp2.json()["publicoAlvo"] is None
    assert event.publico_alvo is None


def test_put_updates_antecedencia_recalculates_notificar_em_and_null_clears_both(app) -> None:
    event = _make_event(
        data=dt.date(2026, 11, 10),
        hora="18:00",
        publico_alvo=["toda_igreja"],
        antecedencia_horas=24,
        notificar_em=dt.datetime(
            2026, 11, 9, 18, 0, tzinfo=dt.timezone(dt.timedelta(hours=-3))
        ),
    )
    session = _FakeSession(roles=["pastor"], event=event)
    client = _client(app, session)

    resp = client.put(
        f"/events/{_EID}",
        headers=_AUTH,
        json={"antecedenciaHoras": 72},
    )
    assert resp.status_code == 200
    assert resp.json()["antecedenciaHoras"] == 72
    assert resp.json()["notificarEm"] == "2026-11-07T18:00:00-03:00"
    assert event.publico_alvo == ["toda_igreja"]
    assert event.canal == "whatsapp"

    # Explicit null limpa janela e notificar_em (ex.: "Sem lembrete" ou "Remover horário específico").
    resp_clear = client.put(
        f"/events/{_EID}",
        headers=_AUTH,
        json={"antecedenciaHoras": None},
    )
    assert resp_clear.status_code == 200
    assert resp_clear.json()["antecedenciaHoras"] is None
    assert resp_clear.json()["notificarEm"] is None
    assert event.antecedencia_horas is None
    assert event.notificar_em is None
    assert event.publico_alvo == ["toda_igreja"]


def test_put_rescheduling_recalculates_relative_notificar_em_but_preserves_custom(app) -> None:
    # Caso 1: antecedencia_horas definida -> mudar data/hora recalcula notificar_em.
    ev_relative = _make_event(
        data=dt.date(2026, 11, 1),
        hora="19:30",
        publico_alvo=["toda_igreja"],
        antecedencia_horas=2,
    )
    session_rel = _FakeSession(roles=["pastor"], event=ev_relative)
    resp_rel = _client(app, session_rel).put(
        f"/events/{_EID}",
        headers=_AUTH,
        json={"data": "2026-11-02", "hora": "20:00"},
    )
    assert resp_rel.status_code == 200
    assert resp_rel.json()["notificarEm"] == "2026-11-02T18:00:00-03:00"

    # Caso 2: notificar_em customizado (antecedencia_horas=None) -> preservado.
    custom_dt = dt.datetime(
        2026, 10, 30, 9, 0, tzinfo=dt.timezone(dt.timedelta(hours=-3))
    )
    ev_custom = _make_event(
        data=dt.date(2026, 11, 1),
        hora="19:30",
        publico_alvo=["pastores"],
        antecedencia_horas=None,
        notificar_em=custom_dt,
    )
    session_custom = _FakeSession(roles=["pastor"], event=ev_custom)
    resp_custom = _client(app, session_custom).put(
        f"/events/{_EID}",
        headers=_AUTH,
        json={"hora": "20:00"},
    )
    assert resp_custom.status_code == 200
    assert resp_custom.json()["notificarEm"] == "2026-10-30T09:00:00-03:00"

    # Caso 3: payload do EventFormModal reenviando a MESMA data/hora com novo
    # título não deve sobrescrever notificar_em explícito mesmo se antecedencia_horas
    # estiver preenchida.
    ev_explicit = _make_event(
        data=dt.date(2026, 11, 1),
        hora="19:30",
        publico_alvo=["pastores"],
        antecedencia_horas=24,
        notificar_em=custom_dt,
    )
    session_exp = _FakeSession(roles=["pastor"], event=ev_explicit)
    resp_exp = _client(app, session_exp).put(
        f"/events/{_EID}",
        headers=_AUTH,
        json={"titulo": "Só mudei o título", "data": "2026-11-01", "hora": "19:30"},
    )
    assert resp_exp.status_code == 200
    assert resp_exp.json()["notificarEm"] == "2026-10-30T09:00:00-03:00"


def test_put_undated_recurring_event_handles_antecedencia_without_error(app) -> None:
    event = _make_event(data=None, recorrencia="semanal")
    session = _FakeSession(roles=["pastor"], event=event)
    resp = _client(app, session).put(
        f"/events/{_EID}",
        headers=_AUTH,
        json={"publicoAlvo": ["toda_igreja"], "antecedenciaHoras": 24},
    )
    assert resp.status_code == 200
    assert resp.json()["publicoAlvo"] == ["toda_igreja"]
    assert resp.json()["antecedenciaHoras"] == 24
    assert resp.json()["notificarEm"] is None


def test_put_does_not_trigger_whatsapp_or_notify(app, monkeypatch) -> None:
    evolution_calls: list = []
    notify_calls: list = []

    monkeypatch.setattr(
        "app.services.evolution.EvolutionClient.send_text",
        lambda self, *args, **kwargs: evolution_calls.append((args, kwargs)),
    )
    monkeypatch.setattr(
        "app.routers.events.notify_event_confirmed",
        lambda db, event: notify_calls.append(event),
    )

    event = _make_event()
    session = _FakeSession(roles=["pastor"], event=event)
    resp = _client(app, session).put(
        f"/events/{_EID}",
        headers=_AUTH,
        json={"publicoAlvo": ["toda_igreja"], "antecedenciaHoras": 24},
    )
    assert resp.status_code == 200
    assert evolution_calls == []
    assert notify_calls == []


# ---- Validação (422) -------------------------------------------------------
@pytest.mark.parametrize(
    "bad_fields",
    [
        {"publicoAlvo": ["jovens"]},
        {"publicoAlvo": ["lideres"]},
        {"publicoAlvo": ["toda_igreja", "pastores", "g12_pastoral", "lideres_celula", "pastores"]},
        {"antecedenciaHoras": -1},
        {"antecedenciaHoras": True},
        {"antecedenciaHoras": False},
        {"antecedenciaHoras": 8761},
    ],
)
def test_create_and_put_reject_invalid_reminder_payloads(app, bad_fields) -> None:
    session_create = _FakeSession(roles=["pastor"])
    resp_create = _client(app, session_create).post(
        "/events",
        headers=_AUTH,
        json={"titulo": "Culto", "data": "2026-11-01", **bad_fields},
    )
    assert resp_create.status_code == 422
    assert session_create.committed is False

    event = _make_event(publico_alvo=["pastores"], antecedencia_horas=24)
    session_put = _FakeSession(roles=["pastor"], event=event)
    resp_put = _client(app, session_put).put(
        f"/events/{_EID}",
        headers=_AUTH,
        json=bad_fields,
    )
    assert resp_put.status_code == 422
    assert session_put.committed is False
    assert event.publico_alvo == ["pastores"]
    assert event.antecedencia_horas == 24


# ---- Permissões (403) ------------------------------------------------------
@pytest.mark.parametrize("role", ["membro", "lider_celula", "lider_g12", "consolidador"])
def test_non_pastor_roles_cannot_create_or_update_reminder_fields(app, role) -> None:
    session_create = _FakeSession(roles=[role])
    resp_create = _client(app, session_create).post(
        "/events",
        headers=_AUTH,
        json={
            "titulo": "Culto",
            "data": "2026-11-01",
            "publicoAlvo": ["toda_igreja"],
            "antecedenciaHoras": 24,
        },
    )
    assert resp_create.status_code == 403
    assert session_create.committed is False

    event = _make_event(publico_alvo=["pastores"], antecedencia_horas=24)
    session_put = _FakeSession(roles=[role], event=event)
    resp_put = _client(app, session_put).put(
        f"/events/{_EID}",
        headers=_AUTH,
        json={"publicoAlvo": ["toda_igreja"], "antecedenciaHoras": 2},
    )
    assert resp_put.status_code == 403
    assert session_put.committed is False
    assert event.publico_alvo == ["pastores"]
    assert event.antecedencia_horas == 24


# ---- Isolamento multi-tenant -----------------------------------------------
def test_create_ignores_client_supplied_tenant_and_binds_authenticated_igreja(app) -> None:
    session = _FakeSession(roles=["pastor"])
    resp = _client(app, session).post(
        "/events",
        headers=_AUTH,
        json={
            "titulo": "Culto",
            "data": "2026-11-01",
            "igreja_id": _OUTRA_IGREJA_ID,
            "igrejaId": _OUTRA_IGREJA_ID,
            "publicoAlvo": ["pastores"],
            "antecedenciaHoras": 2,
        },
    )
    assert resp.status_code == 200
    created = session.added[0]
    assert str(created.igreja_id) == _IGREJA_ID


def test_put_enforces_tenant_filter_and_returns_404_for_other_tenant(app) -> None:
    session = _FakeSession(roles=["pastor"], event=None)
    resp = _client(app, session).put(
        f"/events/{_EID}",
        headers=_AUTH,
        json={"publicoAlvo": ["toda_igreja"], "antecedenciaHoras": 24},
    )
    assert resp.status_code == 404
    assert session.committed is False
    assert len(session.event_statements) == 1
    where = _where_sql(session.event_statements[0])
    assert "events.id" in where
    assert "events.igreja_id" in where


@pytest.mark.parametrize("operation", ["create", "update", "confirm"])
def test_reminder_date_underflow_returns_422(app, operation):
    event = _make_event(data=dt.date.min, hora=None, status="a_confirmar")
    session = _FakeSession(roles=["pastor"], event=event)
    client = _client(app, session)
    payload = {"antecedenciaHoras": 1}
    if operation == "create":
        response = client.post(
            "/events", headers=_AUTH, json={**payload, "data": "0001-01-01", "titulo": "Limite"}
        )
    elif operation == "update":
        response = client.put(f"/events/{_EID}", headers=_AUTH, json=payload)
    else:
        response = client.post(f"/events/{_EID}/confirm", headers=_AUTH, json=payload)
    assert response.status_code == 422
    assert not session.added
    assert not session.committed
    assert event.status == "a_confirmar"
    assert event.antecedencia_horas is None


@pytest.mark.parametrize("instant", ["2026-11-01T17:30:00-03:00", "2026-11-01T16:30:00-03:00"])
def test_form_rescheduling_preserves_dual_reminder_until_window_is_chosen(app, instant):
    original = dt.datetime.fromisoformat(instant)
    event = _make_event(antecedencia_horas=2, notificar_em=original)
    session = _FakeSession(roles=["pastor"], event=event)
    client = _client(app, session)
    form = {"titulo": event.titulo, "data": "2026-11-01", "descricao": event.descricao, "tipo": "culto"}
    response = client.put(
        f"/events/{_EID}", headers=_AUTH, json={**form, "hora": "19:30", "titulo": "Editado"}
    )
    assert response.status_code == 200
    assert (event.antecedencia_horas, event.notificar_em) == (2, original)
    assert session.committed

    session.committed = False
    delayed = {**form, "data": "2026-11-08", "hora": "19:30"}
    response = client.put(f"/events/{_EID}", headers=_AUTH, json=delayed)
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "reminder_choice_required"
    assert (event.data, event.hora, event.notificar_em) == (dt.date(2026, 11, 1), "19:30", original)
    assert not session.committed

    response = client.put(f"/events/{_EID}", headers=_AUTH, json={**form, "hora": "16:00"})
    assert response.status_code == 422
    assert (event.hora, event.antecedencia_horas, event.notificar_em) == ("19:30", 2, original)
    assert not session.committed

    response = client.put(
        f"/events/{_EID}", headers=_AUTH, json={**delayed, "antecedenciaHoras": 2}
    )
    assert response.status_code == 200
    assert response.json()["notificarEm"] == "2026-11-08T17:30:00-03:00"
    assert event.notificar_em == dt.datetime.fromisoformat("2026-11-08T17:30:00-03:00")


@pytest.mark.parametrize("payload", [None, {}, {"publicoAlvo": ["lideres_celula"]}])
def test_confirm_preserves_omitted_preferences(app, payload):
    instant = dt.datetime.fromisoformat("2026-11-01T17:00:00-03:00")
    event = _make_event(
        status="a_confirmar", publico_alvo=["pastores"], notificar_em=instant,
        antecedencia_horas=2, mensagem_confirmacao="Aviso fictício", canal="whatsapp",
    )
    session = _FakeSession(roles=["pastor"], event=event)
    response = _client(app, session).post(f"/events/{_EID}/confirm", headers=_AUTH, json=payload)
    assert response.status_code == 200
    assert session.committed
    assert event.publico_alvo == (payload or {}).get("publicoAlvo", ["pastores"])
    assert (event.notificar_em, event.antecedencia_horas) == (instant, 2)
    assert (event.mensagem_confirmacao, event.canal) == ("Aviso fictício", "whatsapp")


@pytest.mark.parametrize(
    ("payload", "expected", "hours"),
    [
        ({"canal": "whatsapp", "publicoAlvo": ["pastores"], "antecedenciaHoras": 0}, 200, 0),
        ({"canal": "whatsapp", "publicoAlvo": ["pastores"], "notificarEm": "2026-11-01T22:30:00Z"}, 200, None),
        ({"notificarEm": "2026-11-01T22:30:00Z", "antecedenciaHoras": 2}, 200, None),
        ({"notificarEm": "2026-11-01T22:31:00Z"}, 422, None),
        ({"notificarEm": "0001-01-01T00:00:00+01:00"}, 422, None),
        ({"notificarEm": "9999-12-31T23:59:00-03:00"}, 422, None),
    ],
)
def test_confirm_reminder_limits_and_storage(app, payload, expected, hours):
    event = _make_event(status="a_confirmar")
    session = _FakeSession(roles=["pastor"], event=event)
    client = _client(app, session)
    response = client.post(f"/events/{_EID}/confirm", headers=_AUTH, json=payload)
    assert response.status_code == expected
    assert session.committed == (expected == 200)
    assert session.added == []
    assert event.antecedencia_horas == hours
    if expected == 422:
        assert event.status == "a_confirmar"
        assert event.notificar_em is None
        return
    target = dt.datetime.fromisoformat(response.json()["notificarEm"])
    assert target == dt.datetime.fromisoformat("2026-11-01T22:30:00Z")
    if hours is None:
        assert event.notificar_em == target
        session.committed = False
        response = client.put(f"/events/{_EID}", headers=_AUTH, json={"hora": "19:29"})
        assert response.status_code == 422
        assert event.hora == "19:30"
        assert event.notificar_em == target
        assert not session.committed
    else:
        assert event.notificar_em == target


def test_latest_date_checks_utc_range_before_commit(app):
    session = _FakeSession(roles=["pastor"], event=_make_event())
    client = _client(app, session)
    payload = {"data": "9999-12-31", "hora": "23:59", "titulo": "Limite"}
    assert client.post("/events", headers=_AUTH, json=payload).status_code == 422
    assert client.put(f"/events/{_EID}", headers=_AUTH, json=payload).status_code == 422
    assert not session.committed
    assert session.added == []
    assert session.event.data == dt.date(2026, 11, 1)


def test_confirm_with_gate_off_does_not_construct_provider(app, monkeypatch):
    from app.services import event_notify

    def unexpected_provider(*args, **kwargs):
        pytest.fail("Confirmação tentou abrir o provedor com o gate fechado")

    monkeypatch.setattr(event_notify, "EvolutionClient", unexpected_provider)
    session = _FakeSession(roles=["pastor"], event=_make_event(status="a_confirmar"))
    response = _client(app, session).post(
        f"/events/{_EID}/confirm", headers=_AUTH,
        json={"publicoAlvo": ["pastores"], "antecedenciaHoras": 0},
    )
    assert response.status_code == 200
    assert session.committed
    assert session.event.notificado_em is None


@pytest.mark.parametrize("retained", [{}, {"data": "2026-11-01", "hora": "19:30"}, {"data": "2026-11-01", "hora": "19:30", "antecedenciaHoras": 2}])
def test_metadata_edit_preserves_invalid_legacy_reminder(app, retained):
    instant = dt.datetime.fromisoformat("2026-11-01T20:30:00-03:00")
    event = _make_event(antecedencia_horas=2, notificar_em=instant, status="a_confirmar")
    session = _FakeSession(roles=["pastor"], event=event)
    client = _client(app, session)
    response = client.put(f"/events/{_EID}", headers=_AUTH, json={"titulo": "Novo título", **retained})
    assert response.status_code == 200
    assert session.committed
    assert (event.titulo, event.antecedencia_horas, event.notificar_em) == ("Novo título", 2, instant)

    session.committed = False
    response = client.put(f"/events/{_EID}", headers=_AUTH, json={"hora": "20:00"})
    assert response.status_code == 422
    response = client.post(f"/events/{_EID}/confirm", headers=_AUTH)
    assert response.status_code == 422
    assert not session.committed
    assert (event.hora, event.notificar_em, event.status) == ("19:30", instant, "a_confirmar")
