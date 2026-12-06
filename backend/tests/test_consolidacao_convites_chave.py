"""CAP55b — chave de ativação dos convites e rota direta (R-05(b)).

Unitário, sem banco: marco de continuidade, 404 com a chave fechada e o
encerramento do convite pendente pela atribuição direta com a chave aberta.
"""

from __future__ import annotations

import datetime as dt
import uuid
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.db.models import AppUser, Consolidacao, ConsolidacaoConvite
from app.db.session import get_db
from app.deps import CurrentUser, get_current_user
from app.services import consolidacao_convites as convites_service
from app.services.consolidacao_convites import resolve_marco

NOW = dt.datetime(2026, 12, 4, 12, 0, tzinfo=dt.UTC)
_IGREJA_ID = "00000000-0000-0000-0000-000000000001"
_ACTOR_ID = "00000000-0000-0000-0000-0000000000a1"
_RESPONSAVEL_ID = "00000000-0000-0000-0000-0000000000b1"
_CONSOLIDACAO_ID = "00000000-0000-0000-0000-0000000000c1"


@pytest.mark.parametrize(
    ("ativo_desde", "fechamento", "esperado"),
    [
        ("", "", None),
        ("   ", "", None),
        ("ontem", "", None),
        ("2026-12-04T10:00:00", "", None),  # sem fuso
        ("2026-12-04T13:00:00+00:00", "", None),  # futuro
        ("2026-12-04T10:00:00+00:00", "", dt.datetime(2026, 12, 4, 10, 0, tzinfo=dt.UTC)),
        ("2026-12-04T07:00:00-03:00", "", dt.datetime(2026, 12, 4, 10, 0, tzinfo=dt.UTC)),
        # fechamento inválido = fechada (sem recibo legível, sem reativação)
        ("2026-12-04T10:00:00+00:00", "lixo", None),
        ("2026-12-04T10:00:00+00:00", "2026-12-04T09:00:00", None),
        # reativação com marco igual ou anterior ao último fechamento: recusada
        ("2026-12-04T10:00:00+00:00", "2026-12-04T10:00:00+00:00", None),
        ("2026-12-04T10:00:00+00:00", "2026-12-04T11:00:00+00:00", None),
        # rollback: só registrar o fechamento já fecha, mesmo com marco antigo
        ("2026-12-01T10:00:00+00:00", "2026-12-03T10:00:00+00:00", None),
        # reativação válida: marco novo estritamente posterior ao fechamento
        (
            "2026-12-04T10:00:01+00:00",
            "2026-12-04T10:00:00+00:00",
            dt.datetime(2026, 12, 4, 10, 0, 1, tzinfo=dt.UTC),
        ),
    ],
)
def test_marco_de_continuidade_falha_fechado(ativo_desde, fechamento, esperado) -> None:
    assert resolve_marco(ativo_desde, fechamento, now=NOW) == esperado


def _settings(ativo_desde: str = "", fechamento: str = ""):
    return SimpleNamespace(
        consolidacao_convites_ativo_desde=ativo_desde,
        consolidacao_convites_ultimo_fechamento=fechamento,
    )


@pytest.fixture
def chave_fechada(monkeypatch):
    monkeypatch.setattr(convites_service, "get_settings", lambda: _settings())


@pytest.fixture
def chave_aberta(monkeypatch):
    monkeypatch.setattr(
        convites_service,
        "get_settings",
        lambda: _settings("2026-01-01T00:00:00+00:00"),
    )


class _NoDb:
    def __getattr__(self, name):  # pragma: no cover - falha se tocar no banco
        raise AssertionError(f"banco acessado com a chave fechada: {name}")


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("get", "/consolidacao/convites"),
        ("get", f"/consolidacao/convites?after={_CONSOLIDACAO_ID}"),
        ("post", f"/consolidacao/{_CONSOLIDACAO_ID}/convites"),
        (
            "post",
            f"/consolidacao/{_CONSOLIDACAO_ID}/convites/{uuid.uuid4()}/resposta",
        ),
    ],
)
def test_chave_fechada_rotas_novas_dao_404_antes_de_auth_e_banco(
    app, chave_fechada, method, path
) -> None:
    app.dependency_overrides[get_db] = lambda: _NoDb()
    client = TestClient(app)
    response = getattr(client, method)(path)
    assert response.status_code == 404
    assert response.json() == {"detail": "Not Found"}


def test_reabertura_com_marco_nao_posterior_ao_fechamento_continua_404(
    app, monkeypatch
) -> None:
    monkeypatch.setattr(
        convites_service,
        "get_settings",
        lambda: _settings("2026-12-01T10:00:00+00:00", "2026-12-01T10:00:00+00:00"),
    )
    app.dependency_overrides[get_db] = lambda: _NoDb()
    response = TestClient(app).get("/consolidacao/convites")
    assert response.status_code == 404


@pytest.mark.parametrize("method", ["get", "post"])
def test_colecao_antiga_atribuicoes_segue_inexistente(app, chave_aberta, method) -> None:
    client = TestClient(app)
    for path in (
        "/consolidacao/atribuicoes",
        f"/consolidacao/{_CONSOLIDACAO_ID}/atribuicoes",
    ):
        assert getattr(client, method)(path).status_code in (404, 405)
    assert not any(
        "atribuicoes" in getattr(route, "path", "") for route in app.routes
    )


def _compiled(statement) -> str:
    return str(statement.compile(compile_kwargs={"literal_binds": True})).lower()


class _Result:
    def __init__(self, scalar=None) -> None:
        self._scalar = scalar

    def scalar_one_or_none(self):
        return self._scalar


class DirectSession:
    """Sessão falsa estrita: só aceita as instruções esperadas da rota direta."""

    def __init__(self, *, consolidacao, responsavel) -> None:
        self.consolidacao = consolidacao
        self.responsavel = responsavel
        self.consolidacao_sql: list[str] = []
        self.responsavel_sql: list[str] = []
        self.convite_sql: list[str] = []
        self.commits = 0

    def execute(self, statement, *args, **kwargs):
        sql = _compiled(statement)
        table = getattr(statement, "table", None)
        if table is not None and table.name == ConsolidacaoConvite.__tablename__:
            self.convite_sql.append(sql)
            return _Result()
        entity = statement.column_descriptions[0].get("entity")
        if entity is Consolidacao:
            self.consolidacao_sql.append(sql)
            return _Result(self.consolidacao)
        if entity is AppUser:
            self.responsavel_sql.append(sql)
            return _Result(self.responsavel)
        raise AssertionError(f"consulta inesperada: {sql}")

    def flush(self) -> None:
        pass

    def refresh(self, obj) -> None:
        pass

    def commit(self) -> None:
        self.commits += 1

    def close(self) -> None:  # pragma: no cover
        pass


def _current_user() -> CurrentUser:
    return CurrentUser(
        app_user_id=_ACTOR_ID,
        clerk_user_id="clerk_direta",
        igreja_id=_IGREJA_ID,
        email="pastor@example.test",
        nome="Pastor",
        roles=frozenset({"pastor"}),
    )


def _direct(app, session: DirectSession):
    app.dependency_overrides[get_db] = lambda: session
    app.dependency_overrides[get_current_user] = _current_user
    return TestClient(app).post(
        "/pipeline/assign-consolidador",
        headers={"Authorization": "Bearer good"},
        json={"consolidacaoId": _CONSOLIDACAO_ID, "responsavelId": _RESPONSAVEL_ID},
    )


def _consolidacao(responsavel_id=None):
    return SimpleNamespace(
        id=uuid.UUID(_CONSOLIDACAO_ID),
        igreja_id=uuid.UUID(_IGREJA_ID),
        responsavel_id=responsavel_id,
    )


def _responsavel():
    return SimpleNamespace(id=uuid.UUID(_RESPONSAVEL_ID), igreja_id=uuid.UUID(_IGREJA_ID))


def test_direta_com_chave_fechada_e_legada(app, chave_fechada) -> None:
    session = DirectSession(consolidacao=_consolidacao(), responsavel=_responsavel())
    response = _direct(app, session)
    assert response.status_code == 200
    assert response.json() == {
        "status": "assigned",
        "consolidacaoId": _CONSOLIDACAO_ID,
        "responsavelId": _RESPONSAVEL_ID,
    }
    assert len(session.consolidacao_sql) == 1
    assert "for update" not in session.consolidacao_sql[0]
    assert session.convite_sql == []
    assert session.commits == 1


@pytest.mark.parametrize(
    "responsavel_atual",
    [None, uuid.UUID(_RESPONSAVEL_ID)],  # A→B e A→A (mesmo responsável)
)
def test_direta_com_chave_aberta_trava_e_encerra_pendente(
    app, chave_aberta, responsavel_atual
) -> None:
    session = DirectSession(
        consolidacao=_consolidacao(responsavel_atual), responsavel=_responsavel()
    )
    response = _direct(app, session)
    assert response.status_code == 200
    assert response.json() == {
        "status": "assigned",
        "consolidacaoId": _CONSOLIDACAO_ID,
        "responsavelId": _RESPONSAVEL_ID,
    }
    assert len(session.consolidacao_sql) == 1
    assert session.consolidacao_sql[0].rstrip().endswith("for update")
    assert len(session.responsavel_sql) == 1
    assert len(session.convite_sql) == 1
    update_sql = session.convite_sql[0]
    assert update_sql.startswith("update consolidacao_convites set")
    assert "status='obsoleta'" in update_sql.replace(" ", "")
    assert "encerrado_em=clock_timestamp()" in update_sql.replace(" ", "")
    assert update_sql.endswith(
        "where consolidacao_convites.igreja_id = "
        f"'{_IGREJA_ID.replace('-', '')}' "
        "and consolidacao_convites.consolidacao_id = "
        f"'{_CONSOLIDACAO_ID.replace('-', '')}' "
        "and consolidacao_convites.status = 'atribuida'"
    )
    assert session.commits == 1


def test_direta_com_chave_aberta_mantem_404_e_papeis(app, chave_aberta) -> None:
    session = DirectSession(consolidacao=None, responsavel=_responsavel())
    assert _direct(app, session).status_code == 404
    assert session.convite_sql == []
