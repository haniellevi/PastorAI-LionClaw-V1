"""Synthetic defensive and contract tests for CAP27 listing & search.

Covers:
  - GET /contacts with ``q`` and ``view=pending`` (sem acompanhamento) across
    wide and restricted roles, literal wildcard escaping, and fail-closed scope;
  - GET /pipeline with optional ``q`` search, ``group`` filter
    (``novos-contatos`` / ``visitantes``), deterministic ordering, and explicit
    tenant filter in leader projection;
  - GET /pipeline/summary aggregate query respecting tenant, CSIM, archived,
    and role scope predicates;
  - Input validation (422 before DB) and backward compatibility when ``q`` and
    ``group`` are omitted.

All fixtures and identifiers are purely synthetic (offline SQLAlchemy inspection
and FastAPI TestClient — no live DB, no real data, no exploit payloads).
"""

from __future__ import annotations

import datetime as dt
import uuid
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.dialects import postgresql
from sqlalchemy.sql import operators

from app.db.models import AppUser, Celula, Pessoa
from app.db.session import get_db
from app.deps import CurrentUser, get_current_user
from app.services.clerk import get_clerk_client
from tests.conftest import FakeClerk

_IGREJA_A = uuid.UUID("00000000-0000-0000-0000-000000000001")
_IGREJA_B = uuid.UUID("00000000-0000-0000-0000-000000000002")
_APP_USER = uuid.UUID("00000000-0000-0000-0000-0000000000a1")
_ACTOR_PESSOA = uuid.UUID("00000000-0000-0000-0000-0000000000b1")
_CONTACT_1 = uuid.UUID("00000000-0000-0000-0000-0000000000c1")
_CONTACT_2 = uuid.UUID("00000000-0000-0000-0000-0000000000c2")


class _Result:
    def __init__(self, *, scalar=None, rows=(), one_row=None) -> None:
        self._scalar = scalar
        self._rows = list(rows)
        self._one_row = one_row

    def scalar_one(self):
        return self._scalar

    def scalar_one_or_none(self):
        return self._scalar

    def one(self):
        return self._one_row

    def scalars(self):
        return SimpleNamespace(all=lambda: list(self._rows))


class _CaptureSession:
    """Offline session capturing compiled SQLAlchemy statements."""

    def __init__(
        self,
        *,
        actor_pessoa_id: uuid.UUID | None = _ACTOR_PESSOA,
        people=(),
        total: int | None = None,
        summary_counts: tuple[int, int, int, int] = (0, 0, 0, 0),
        leader_ids=(),
    ) -> None:
        self.actor_pessoa_id = actor_pessoa_id
        self.people = list(people)
        self.total = len(self.people) if total is None else total
        self.summary_counts = summary_counts
        self.leader_ids = list(leader_ids)
        self.statements: list = []

    def execute(self, statement, params=None) -> _Result:
        self.statements.append(statement)
        sql = str(statement).lower()
        descriptions = list(getattr(statement, "column_descriptions", []) or [])
        first = descriptions[0] if descriptions else {}
        entity = first.get("entity")

        if entity is AppUser and first.get("name") == "pessoa_id":
            return _Result(scalar=self.actor_pessoa_id)
        if "pipeline_total" in sql:
            return _Result(
                one_row=SimpleNamespace(
                    pipeline_total=self.summary_counts[0],
                    pipeline_new=self.summary_counts[1],
                    pipeline_unlinked=self.summary_counts[2],
                    pipeline_decisions=self.summary_counts[3],
                )
            )
        if "count(" in sql and "pessoas" in sql:
            return _Result(scalar=self.total)
        if entity is Pessoa:
            return _Result(rows=self.people)
        if entity is Celula:
            return _Result(rows=self.leader_ids)
        return _Result()

    def close(self) -> None:  # pragma: no cover
        pass


def _user(*roles: str) -> CurrentUser:
    return CurrentUser(
        app_user_id=str(_APP_USER),
        clerk_user_id="clerk-cap27-synthetic",
        igreja_id=str(_IGREJA_A),
        email="cap27@example.test",
        nome="Cap27 Synthetic",
        roles=frozenset(roles),
    )


def _person(
    pessoa_id: uuid.UUID,
    *,
    nome: str = "Visitante Teste",
    subetapa: str | None = "visitante",
    presencas: int = 1,
) -> Pessoa:
    return Pessoa(
        id=pessoa_id,
        igreja_id=_IGREJA_A,
        nome=nome,
        telefone="11999990001",
        email="visitante@example.test",
        genero=None,
        tipo="visitante",
        etapa="ganhar",
        subetapa=subetapa,
        acompanhamento=None,
        sem_interesse=False,
        sem_interesse_motivo=None,
        presencas_celula=presencas,
        aceitou_jesus=False,
        celula_id=None,
        lider_id=None,
        consentimento=False,
        optout=False,
        apto_lider=False,
        arquivada_em=None,
        created_at=dt.datetime(2026, 10, 1, tzinfo=dt.UTC),
    )


def _compile_pg(statement) -> str:
    return str(
        statement.compile(
            dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}
        )
    ).replace("\n", " ")


def _people_statements(session: _CaptureSession) -> list:
    return [
        stmt
        for stmt in session.statements
        if "pessoas" in str(stmt).lower() and "app_users" not in str(stmt).lower()
    ]


def _client(app, *, session: _CaptureSession, user: CurrentUser) -> TestClient:
    app.dependency_overrides[get_db] = lambda: session
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app)


# ---------------------------------------------------------------------------
# GET /contacts — busca + view=pending + escopo preservado
# ---------------------------------------------------------------------------
def test_contacts_pending_search_escapes_wildcards_and_keeps_scope(app) -> None:
    session = _CaptureSession(total=0)
    response = _client(app, session=session, user=_user("lider_celula")).get(
        "/contacts", params={"view": "pending", "q": "100%_ana\\b"}
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["searchSupported"] is True
    assert body["total"] == 0

    statements = _people_statements(session)
    assert len(statements) == 2  # count + rows
    for stmt in statements:
        sql = _compile_pg(stmt)
        assert "pessoas.igreja_id" in sql
        assert str(_IGREJA_A) in sql
        assert str(_IGREJA_B) not in sql
        assert "pessoas.arquivada_em IS NULL" in sql
        assert "pessoas.celula_id IS NULL" in sql
        assert "celula_membro.ativo IS true" in sql
        assert "conversations.assumido_por" in sql
        # Wildcards % e _ são escapados literalmente (ESCAPE '/'; %% em literal_binds)
        assert "100/%%/_ana" in sql
        assert "ESCAPE '/'" in sql
        # Precedência: o OR da busca fica em AND com escopo/tenant no topo do WHERE
        assert stmt.whereclause.operator is operators.and_


def test_contacts_search_unlinked_restricted_role_remains_fail_closed(app) -> None:
    session = _CaptureSession(actor_pessoa_id=None, total=0)
    response = _client(app, session=session, user=_user("membro")).get(
        "/contacts", params={"view": "pending", "q": "Maria"}
    )

    assert response.status_code == 200, response.text
    assert response.json()["items"] == []
    statements = _people_statements(session)
    assert len(statements) == 2
    for stmt in statements:
        sql = _compile_pg(stmt)
        assert "false" in sql.lower()


@pytest.mark.parametrize(
    "params",
    [
        {"q": "x" * 121},
        {"celulaId": "not-a-uuid"},
        {"view": "invalido"},
    ],
)
def test_contacts_rejects_invalid_search_or_filter_before_db(app, params) -> None:
    session = _CaptureSession()
    response = _client(app, session=session, user=_user("admin")).get(
        "/contacts", params=params
    )
    assert response.status_code == 422
    assert session.statements == []


# ---------------------------------------------------------------------------
# GET /pipeline — busca, grupo (novos-contatos / visitantes), ordenação e compat
# ---------------------------------------------------------------------------
def test_pipeline_search_and_group_preserve_csim_archived_and_scope(app) -> None:
    visitor = _person(_CONTACT_1, nome="Ana Visitante", subetapa="visitante")
    session = _CaptureSession(people=[visitor], total=1, leader_ids=[_CONTACT_1])
    response = _client(app, session=session, user=_user("operador")).get(
        "/pipeline",
        params={"etapa": "ganhar", "group": "visitantes", "q": "50%_Ana"},
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["total"] == 1
    assert body["items"][0]["id"] == str(_CONTACT_1)
    assert body["items"][0]["liderDeCelula"] is True

    people_stmts = _people_statements(session)
    assert len(people_stmts) == 2
    for stmt in people_stmts:
        sql = _compile_pg(stmt)
        assert stmt.whereclause.operator is operators.and_
        assert "pessoas.igreja_id" in sql
        assert str(_IGREJA_A) in sql
        assert "pessoas.arquivada_em IS NOT DISTINCT FROM NULL" in sql
        assert "pessoas.sem_interesse IS false" in sql
        assert "conversations.assumido_por" in sql
        assert "pessoas.etapa IS NULL OR pessoas.etapa = 'ganhar'" in sql
        assert "50/%%/_Ana" in sql
        assert "ESCAPE '/'" in sql
        assert "NOT CASE WHEN (pessoas.subetapa = 'novo_contato')" in sql

    rows_sql = _compile_pg(people_stmts[1])
    assert "ORDER BY pessoas.created_at DESC, pessoas.id DESC" in rows_sql

    # _active_leader_ids recebe filtro explícito de igreja_id
    leader_stmt = [
        s for s in session.statements if "celulas.lider_id" in str(s).lower()
    ][0]
    leader_sql = _compile_pg(leader_stmt)
    assert "celulas.igreja_id" in leader_sql
    assert str(_IGREJA_A) in leader_sql


def test_pipeline_novos_contatos_group_uses_classify_ganhar_case(app) -> None:
    new_contact = _person(
        _CONTACT_2, nome="Novo Contato", subetapa="novo_contato", presencas=0
    )
    session = _CaptureSession(people=[new_contact], total=1)
    response = _client(app, session=session, user=_user("pastor")).get(
        "/pipeline", params={"etapa": "ganhar", "group": "novos-contatos"}
    )

    assert response.status_code == 200, response.text
    assert [item["id"] for item in response.json()["items"]] == [str(_CONTACT_2)]
    for stmt in _people_statements(session):
        sql = _compile_pg(stmt)
        assert "CASE WHEN (pessoas.subetapa = 'novo_contato') THEN true" in sql
        assert "WHEN (pessoas.subetapa = 'visitante') THEN false" in sql
        assert "coalesce(pessoas.presencas_celula, 0) <= 0" in sql
        assert "NOT (CASE" not in sql


@pytest.mark.parametrize(
    "params",
    [
        {"group": "outro"},
        {"etapa": "invalida"},
        {"q": "x" * 121},
    ],
)
def test_pipeline_rejects_invalid_params_before_db(app, params) -> None:
    session = _CaptureSession()
    response = _client(app, session=session, user=_user("admin")).get(
        "/pipeline", params=params
    )
    assert response.status_code == 422
    assert session.statements == []


# ---------------------------------------------------------------------------
# GET /pipeline/summary — contagem agregada bounded com escopo preservado
# ---------------------------------------------------------------------------
def test_pipeline_summary_requires_auth(app) -> None:
    session = _CaptureSession()
    app.dependency_overrides[get_db] = lambda: session
    app.dependency_overrides[get_clerk_client] = lambda: FakeClerk()
    response = TestClient(app).get("/pipeline/summary")
    assert response.status_code == 401
    assert session.statements == []


def test_pipeline_summary_returns_bounded_counts_with_scope_and_search(app) -> None:
    session = _CaptureSession(summary_counts=(5, 2, 2, 1))
    response = _client(app, session=session, user=_user("lider_celula")).get(
        "/pipeline/summary", params={"etapa": "ganhar", "q": "Ana_1"}
    )

    assert response.status_code == 200, response.text
    assert response.json() == {
        "total": 5,
        "novosContatos": 2,
        "visitantesSemCelula": 2,
        "visitantesComDecisao": 1,
    }
    people_stmts = _people_statements(session)
    assert len(people_stmts) == 1
    sql = _compile_pg(people_stmts[0])
    assert people_stmts[0].whereclause.operator is operators.and_
    assert "pessoas.igreja_id" in sql
    assert str(_IGREJA_A) in sql
    assert "pessoas.arquivada_em IS NOT DISTINCT FROM NULL" in sql
    assert "pessoas.sem_interesse IS false" in sql
    assert "celula_membro.ativo IS true" in sql
    assert "pessoas.etapa IS NULL OR pessoas.etapa = 'ganhar'" in sql
    assert "Ana/_1" in sql
    assert "ESCAPE '/'" in sql
    assert "pessoas.celula_id IS NULL" in sql
    assert "pessoas.aceitou_jesus IS true" in sql


def test_pipeline_summary_unlinked_member_is_fail_closed(app) -> None:
    session = _CaptureSession(actor_pessoa_id=None, summary_counts=(0, 0, 0, 0))
    response = _client(app, session=session, user=_user("membro")).get(
        "/pipeline/summary", params={"etapa": "ganhar"}
    )

    assert response.status_code == 200, response.text
    assert response.json() == {
        "total": 0,
        "novosContatos": 0,
        "visitantesSemCelula": 0,
        "visitantesComDecisao": 0,
    }
    sql = _compile_pg(_people_statements(session)[0])
    assert "false" in sql.lower()


def test_pipeline_whitespace_search_adds_no_ilike_filter(app) -> None:
    session = _CaptureSession(total=0)
    response = _client(app, session=session, user=_user("pastor")).get(
        "/pipeline", params={"etapa": "ganhar", "q": "   "}
    )
    assert response.status_code == 200, response.text
    for stmt in _people_statements(session):
        assert "ILIKE" not in _compile_pg(stmt)


@pytest.mark.parametrize(
    "params",
    [
        {"etapa": "invalida"},
        {"q": "x" * 121},
    ],
)
def test_pipeline_summary_rejects_invalid_params_before_db(app, params) -> None:
    session = _CaptureSession()
    response = _client(app, session=session, user=_user("pastor")).get(
        "/pipeline/summary", params=params
    )
    assert response.status_code == 422
    assert session.statements == []
