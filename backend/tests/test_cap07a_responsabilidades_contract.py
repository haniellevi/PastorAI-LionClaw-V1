"""Contrato offline de Responsabilidades (CAP07a).

Sem banco: prova só o que não depende de PostgreSQL — rotas registradas no app
real, validação do payload/query antes de qualquer acesso ao banco, papéis do
``require_role`` e o dia civil da igreja. O comportamento com dados, RLS,
integridade temporal e exclusão de igreja fica em
``test_cap07a_responsabilidades_pg17.py`` (PostgreSQL real, dados fictícios).

``get_current_user`` é simulado aqui (identidade fictícia, sem IdP): isto NÃO
prova autenticação; a prova pelo caminho real fica no teste PostgreSQL.
"""

from __future__ import annotations

from contextlib import nullcontext
from datetime import date, datetime, timezone
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.engine.result import IteratorResult, SimpleResultMetaData

from app import datas
from app.db.session import get_db
from app.deps import CurrentUser, get_current_user

PESSOA = "11111111-0000-0000-0000-000000000001"


def _principal(*roles: str) -> CurrentUser:
    return CurrentUser(
        app_user_id=str(uuid4()),
        clerk_user_id="clerk-ficticio",
        igreja_id=str(uuid4()),
        email="ficticio@example.invalid",
        nome="Fictício",
        roles=frozenset(roles),
    )


class _UnusableDb:
    """Qualquer uso do banco neste caminho é falha do teste."""

    def __getattr__(self, name):
        raise AssertionError(f"o banco não deve ser acessado neste caminho ({name})")


def _db_must_not_be_used():
    yield _UnusableDb()


@pytest.fixture()
def client_as():
    from app.routers.responsabilidades import router

    def _make(*roles: str) -> TestClient:
        api = FastAPI()
        api.include_router(router)
        api.dependency_overrides[get_current_user] = lambda: _principal(*roles)
        api.dependency_overrides[get_db] = _db_must_not_be_used
        return TestClient(api, raise_server_exceptions=False)

    return _make


def test_create_app_registers_the_three_routes_consumed_by_the_ui():
    from app.main import create_app

    routes = {
        (method, route.path)
        for route in create_app().routes
        for method in getattr(route, "methods", ()) or ()
    }
    assert ("GET", "/responsabilidades") in routes
    assert ("POST", "/responsabilidades") in routes
    assert ("POST", "/responsabilidades/{responsabilidade_id}/encerrar") in routes
    assert ("GET", "/responsabilidades/capacidades") in routes
    assert ("POST", "/responsabilidades/{responsabilidade_id}/retificar") in routes
    # Sem rota de exclusão ou edição livre: o histórico só admite encerramento.
    assert not {
        (m, p) for m, p in routes
        if p.startswith("/responsabilidades") and m in {"DELETE", "PUT", "PATCH"}
    }


@pytest.mark.parametrize(
    "role", ["lider_g12", "lider_consol", "lider_celula", "lider_mult", "membro", "operador"]
)
def test_roles_outside_admin_and_pastor_get_403_before_touching_the_database(client_as, role):
    client = client_as(role)
    assert client.get("/responsabilidades").status_code == 403
    assert client.post(
        "/responsabilidades",
        json={"pessoa_id": PESSOA, "setor": "agenda", "inicio": "2026-12-10", "fim": None},
    ).status_code == 403
    assert client.post(
        f"/responsabilidades/{uuid4()}/encerrar", json={"fim": "2026-12-20"}
    ).status_code == 403


@pytest.mark.parametrize(
    "body",
    [
        {"pessoa_id": PESSOA, "setor": "qualquer", "inicio": "2026-12-10"},
        {"pessoa_id": "nao-e-uuid", "setor": "agenda", "inicio": "2026-12-10"},
        {"pessoa_id": PESSOA, "setor": "agenda"},
        {"pessoa_id": PESSOA, "setor": "agenda", "inicio": "2026-12-10", "igreja_id": PESSOA},
        {"pessoa_id": PESSOA, "setor": "agenda", "inicio": "2026-12-10", "atribuida_por": PESSOA},
    ],
)
def test_assignment_payload_is_strict(client_as, body):
    assert client_as("admin").post("/responsabilidades", json=body).status_code == 422


@pytest.mark.parametrize(
    "body", [{}, {"fim": "nao-data"}, {"fim": "2026-12-20", "encerrada_por": PESSOA}]
)
def test_closing_payload_is_strict(client_as, body):
    response = client_as("pastor").post(f"/responsabilidades/{uuid4()}/encerrar", json=body)
    assert response.status_code == 422


@pytest.mark.parametrize(
    "params",
    [{"limit": 0}, {"limit": 101}, {"offset": -1}, {"setor": "qualquer"}, {"em": "ontem"}, {"ciente_anulacao": "talvez"}],
)
def test_list_query_is_bounded(client_as, params):
    assert client_as("admin").get("/responsabilidades", params=params).status_code == 422


def test_write_capability_is_closed_by_default():
    from app.config import Settings

    assert Settings.model_fields["responsabilidades_escrita_enabled"].default is False


@pytest.fixture()
def escrita(monkeypatch):
    from app.config import get_settings

    def _set(value: bool) -> None:
        monkeypatch.setattr(get_settings(), "responsabilidades_escrita_enabled", value)

    return _set


@pytest.mark.parametrize("role", ["admin", "pastor"])
def test_closed_writes_answer_503_without_touching_the_database(client_as, escrita, role):
    escrita(False)
    client = client_as(role)
    created = client.post(
        "/responsabilidades",
        json={"pessoa_id": PESSOA, "setor": "agenda", "inicio": "2026-12-10", "fim": None},
    )
    closed = client.post(f"/responsabilidades/{uuid4()}/encerrar", json={"fim": "2026-12-20"})
    rectified = client.post(f"/responsabilidades/{uuid4()}/retificar",
                            json={"motivo": "Lançamento na Pessoa errada"})
    for response in (created, closed, rectified):
        assert response.status_code == 503
        assert response.json()["detail"] == (
            "O registro de responsabilidades ainda não foi habilitado. "
            "A consulta continua disponível."
        )


def test_closed_writes_still_validate_and_authorize_first(client_as, escrita):
    escrita(False)
    # Papel fora de admin/pastor continua 403 e payload inválido continua 422.
    assert client_as("membro").post(
        "/responsabilidades",
        json={"pessoa_id": PESSOA, "setor": "agenda", "inicio": "2026-12-10", "fim": None},
    ).status_code == 403
    assert client_as("admin").post(
        "/responsabilidades", json={"pessoa_id": PESSOA, "setor": "qualquer", "inicio": "2026-12-10"}
    ).status_code == 422


@pytest.mark.parametrize("enabled", [False, True])
def test_capabilities_report_the_server_state(monkeypatch, client_as, escrita, enabled):
    from app.services import responsabilidades as service

    escrita(enabled)
    seen = []
    monkeypatch.setattr(service, "_autor", lambda db, user: seen.append(user.roles) or (None, None))
    response = client_as("pastor").get("/responsabilidades/capacidades", params={"ciente_anulacao": "true"})
    assert response.status_code == 200
    assert response.json() == {"escrita_habilitada": enabled, "retificacao_disponivel": enabled}
    assert seen == [frozenset({"pastor"})]  # papel vivo conferido, como na listagem


@pytest.mark.parametrize("params", [{}, {"ciente_anulacao": "false"}])
def test_tab_that_does_not_understand_annulment_is_offered_no_writes(monkeypatch, client_as, escrita, params):
    from app.services import responsabilidades as service

    escrita(True)
    monkeypatch.setattr(service, "_autor", lambda db, user: (None, None))
    response = client_as("pastor").get("/responsabilidades/capacidades", params=params)
    assert response.json() == {"escrita_habilitada": False, "retificacao_disponivel": False}


@pytest.mark.parametrize("params,aware", [({}, False), ({"ciente_anulacao": "true"}, True)])
def test_list_passes_the_compatibility_signal_to_the_query(monkeypatch, client_as, params, aware):
    from app.services import responsabilidades as service

    seen = {}
    monkeypatch.setattr(service, "listar", lambda db, user, **kwargs: seen.update(kwargs) or [])
    assert client_as("pastor").get("/responsabilidades", params=params).status_code == 200
    assert seen["ciente_anulacao"] is aware


def test_compatibility_signal_grants_nothing(client_as):
    client = client_as("lider_g12")
    for path in ("/responsabilidades", "/responsabilidades/capacidades"):
        assert client.get(path, params={"ciente_anulacao": "true"}).status_code == 403


def test_capabilities_are_restricted_like_the_list(client_as):
    assert client_as("lider_g12").get("/responsabilidades/capacidades").status_code == 403


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"motivo": "curto"},
        {"motivo": "          espaços  "},
        {"motivo": "x" * 501},
        {"motivo": "Motivo válido de teste", "anulada_por": PESSOA},
        {"motivo": "Motivo válido de teste", "anulada_em": "2026-12-04T00:00:00Z"},
        {"motivo": "Motivo válido de teste", "correcao": {"pessoa_id": PESSOA, "setor": "agenda"}},
        {"motivo": "Motivo válido de teste",
         "correcao": {"pessoa_id": PESSOA, "setor": "agenda", "inicio": "2026-12-10", "retifica_id": PESSOA}},
    ],
)
def test_rectification_payload_is_strict(client_as, body):
    response = client_as("admin").post(f"/responsabilidades/{uuid4()}/retificar", json=body)
    assert response.status_code == 422


@pytest.mark.parametrize("role", ["lider_g12", "membro", "operador"])
def test_rectification_is_restricted_to_admin_and_pastor(client_as, role):
    response = client_as(role).post(f"/responsabilidades/{uuid4()}/retificar",
                                    json={"motivo": "Lançamento na Pessoa errada"})
    assert response.status_code == 403


class _SectorDb:
    """Sessão falsa: papéis vivos da conta e uma linha de responsabilidade."""

    def __init__(self, roles, setor):
        self.roles, self.setor, self.writes, self.committed = roles, setor, [], False

    def begin_nested(self):
        return nullcontext()

    def commit(self):
        self.committed = True

    def scalar(self, statement):
        return SimpleNamespace(id=UUID(PESSOA), arquivada_em=None)

    def execute(self, statement, params):
        sql = str(statement)
        if "join user_roles" in sql:
            return IteratorResult(SimpleResultMetaData(["papel"]), iter([(r,) for r in self.roles]))
        if not sql.startswith("select"):
            self.writes.append(sql.split()[0])
        row = {"id": uuid4(), "setor": params.get("setor", self.setor), "inicio": date(2026, 1, 1),
               "fim": None, "anulada_em": None, "encerrada_em": None}
        return IteratorResult(SimpleResultMetaData(list(row)), iter([tuple(row.values())]))


@pytest.mark.parametrize("action, atual, novo", [
    ("atribuir", None, "conhecimento_oficial"),
    ("encerrar", "conhecimento_oficial", None),
    ("retificar", "conhecimento_oficial", None),
    ("retificar", "conhecimento_oficial", "agenda"),
    ("retificar", "agenda", "conhecimento_oficial"),
    ("atribuir", None, "agenda"), ("encerrar", "agenda", None), ("retificar", "agenda", "agenda"),
])
@pytest.mark.parametrize("roles", [("pastor",), ("admin",), ("pastor", "admin"), ("admin", "pastor")])
def test_only_the_admin_defines_who_answers_for_official_knowledge(
        client_as, escrita, action, atual, novo, roles):
    escrita(True)
    db = _SectorDb(roles, atual)
    client = client_as("pastor")
    client.app.dependency_overrides[get_db] = lambda: db
    assignment = {"pessoa_id": PESSOA, "setor": novo, "inicio": "2026-12-10", "fim": None}
    body = {
        "atribuir": assignment,
        "encerrar": {"fim": "2999-12-31"},
        "retificar": {"motivo": "Lançamento na Pessoa errada",
                      "correcao": assignment if novo else None},
    }[action]
    path = "/responsabilidades" + ("" if action == "atribuir" else f"/{uuid4()}/{action}")
    response = client.post(path, json=body)
    if "admin" in roles or "conhecimento_oficial" not in (atual, novo):
        assert response.status_code == (201 if action == "atribuir" else 200)
        assert db.writes and db.committed
        return
    # 409 e não 403: na tela publicada, um 403 ao salvar troca a página inteira.
    assert response.status_code == 409
    assert response.json() == {
        "detail": "Só o administrador define o responsável por Conhecimento oficial."}
    assert db.writes == [] and not db.committed


def test_ui_setores_match_the_router_literal():
    from typing import get_args

    from app.routers.responsabilidades import Setor

    # Mesmos 7 setores da UI publicada e do CHECK da migration.
    assert set(get_args(Setor)) == {
        "atendimento", "consolidacao", "central_celulas", "universidade_vida",
        "capacitacao_destino", "agenda", "conhecimento_oficial",
    }


def test_church_day_uses_sao_paulo_not_server_timezone(monkeypatch):
    instant = datetime(2026, 12, 5, 2, 30, tzinfo=timezone.utc)  # 23:30 do dia 4 em SP

    class _FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return instant.astimezone(tz) if tz else instant.replace(tzinfo=None)

    monkeypatch.setattr(datas, "datetime", _FixedDatetime)
    assert datas.hoje_da_igreja() == date(2026, 12, 4)
