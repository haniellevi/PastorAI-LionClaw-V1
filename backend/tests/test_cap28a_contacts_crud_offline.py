"""Provas offline do recorte CAP28a: POST /contacts, GET /contacts/{id} e PATCH /contacts/{id}.

Cobre sem banco real ou credenciais:
  - RBAC legítimo e rejeições esperadas (papéis tenant-wide no cadastro, apenas
    ``admin`` na edição, escopo de detalhe e 401 sem token);
  - Validação de borda e erros (422/409), incluindo recusa de ``null`` explícito
    em campos obrigatórios (``nome``/``telefone``) e captura de ``23505``
    residual de ``uq_pessoas_telefone_ativa`` no PATCH;
  - Deduplicação por telefone canônico no POST e colisão no PATCH ignorando
    registros arquivados (``arquivada_em IS NOT NULL``) e respeitando o
    isolamento entre duas igrejas fictícias;
  - Contrato de edição parcial do painel vigente (limpeza explícita de campos
    opcionais com ``null``, atualização/limpeza de ``semInteresseMotivo`` sem
    reenviar ``semInteresse`` e preservação de consentimento/optout CAP13).
"""

from __future__ import annotations

import datetime as dt
import re
import uuid
from contextlib import nullcontext
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.exc import IntegrityError

from app.db.models import AppUser, Celula, Pessoa
from app.db.session import get_db
from app.deps import CurrentUser, get_current_user
from app.services.clerk import get_clerk_client
from tests.conftest import FakeClerk, make_app_user

_IGREJA_A = uuid.UUID("00000000-0000-0000-0000-000000000001")
_IGREJA_B = uuid.UUID("00000000-0000-0000-0000-000000000002")
_APP_USER_A = uuid.UUID("00000000-0000-0000-0000-0000000000a1")

_PID_ACTIVE = uuid.UUID("00000000-0000-0000-0000-0000000000b1")
_PID_OTHER = uuid.UUID("00000000-0000-0000-0000-0000000000b2")
_PID_ARCHIVED = uuid.UUID("00000000-0000-0000-0000-0000000000b3")
_PID_CHURCH_B = uuid.UUID("00000000-0000-0000-0000-0000000000b9")

_AUTH = {"Authorization": "Bearer good"}

_IGREJA_EQ = re.compile(r"pessoas\.igreja_id = :(\w+)")
_ID_EQ = re.compile(r"pessoas\.id = :(\w+)")
_ID_NE = re.compile(r"pessoas\.id != :(\w+)")


class _Result:
    def __init__(self, *, scalar=None, scalars=None) -> None:
        self._scalar = scalar
        self._scalars = list(scalars or [])

    def scalar_one_or_none(self):
        return self._scalar

    def scalar_one(self):
        return self._scalar

    def scalars(self):
        return SimpleNamespace(all=lambda: list(self._scalars))


class _ContactsSession:
    """Fake de sessão que compila o WHERE real de Pessoa (igreja, id, arquivada_em)."""

    def __init__(
        self,
        *,
        app_user=None,
        roles=("admin",),
        pessoas=(),
        led_cell_id: uuid.UUID | None = None,
        celula_nome: str | None = None,
        flush_error: BaseException | None = None,
    ) -> None:
        self.app_user = app_user or make_app_user()
        self.roles = list(roles)
        self.pessoas = list(pessoas)
        self.led_cell_id = led_cell_id
        self.celula_nome = celula_nome
        self.flush_error = flush_error
        self.added: list = []
        self.flushed = 0
        self.committed = False
        self.rolled_back = False

    def _query_pessoas(self, statement) -> _Result:
        compiled = statement.compile()
        sql = str(compiled)
        params = compiled.params
        rows = list(self.pessoas)

        m = _IGREJA_EQ.search(sql)
        if m:
            wanted = str(params[m.group(1)])
            rows = [p for p in rows if str(p.igreja_id) == wanted]
        m = _ID_EQ.search(sql)
        if m:
            wanted = str(params[m.group(1)])
            rows = [p for p in rows if str(p.id) == wanted]
        m = _ID_NE.search(sql)
        if m:
            excluded = str(params[m.group(1)])
            rows = [p for p in rows if str(p.id) != excluded]
        if "pessoas.arquivada_em IS NULL" in sql:
            rows = [p for p in rows if getattr(p, "arquivada_em", None) is None]

        return _Result(scalar=rows[0] if rows else None, scalars=rows)

    def execute(self, statement, params=None) -> _Result:
        descs = list(getattr(statement, "column_descriptions", []) or [])
        d0 = descs[0] if descs else {}
        ent = d0.get("entity")
        if ent is AppUser:
            return _Result(scalar=self.app_user)
        if ent is Celula:
            if d0.get("name") == "nome":
                return _Result(scalar=self.celula_nome)
            return _Result(scalar=self.led_cell_id)
        if ent is Pessoa:
            return self._query_pessoas(statement)
        return _Result(scalars=self.roles)

    def add(self, obj) -> None:
        self.added.append(obj)

    def begin_nested(self):
        return nullcontext()

    def flush(self) -> None:
        self.flushed += 1
        if self.flush_error is not None:
            raise self.flush_error

    def refresh(self, obj) -> None:
        if getattr(obj, "id", None) is None:
            obj.id = uuid.uuid4()
        if getattr(obj, "presencas_celula", None) is None:
            obj.presencas_celula = 0
        if getattr(obj, "aceitou_jesus", None) is None:
            obj.aceitou_jesus = False
        if getattr(obj, "sem_interesse", None) is None:
            obj.sem_interesse = False
        if getattr(obj, "apto_lider", None) is None:
            obj.apto_lider = False
        if getattr(obj, "consentimento", None) is None:
            obj.consentimento = False
        if getattr(obj, "optout", None) is None:
            obj.optout = False

    def commit(self) -> None:
        self.committed = True

    def rollback(self) -> None:
        self.rolled_back = True

    def close(self) -> None:  # pragma: no cover
        pass


def _make_pessoa(
    *,
    pessoa_id: uuid.UUID = _PID_ACTIVE,
    igreja_id: uuid.UUID = _IGREJA_A,
    nome: str = "Contato Fictício",
    telefone: str = "00999990001",
    email: str | None = "contato@example.test",
    genero: str | None = "f",
    faixa_etaria: str | None = "adulto",
    endereco: str | None = "Rua Fictícia, 10",
    tipo: str | None = "visitante",
    sem_interesse: bool = False,
    sem_interesse_motivo: str | None = None,
    apto_lider: bool = False,
    consentimento: bool = False,
    optout: bool = False,
    arquivada_em: dt.datetime | None = None,
) -> SimpleNamespace:
    return SimpleNamespace(
        id=pessoa_id,
        igreja_id=igreja_id,
        nome=nome,
        telefone=telefone,
        email=email,
        genero=genero,
        faixa_etaria=faixa_etaria,
        endereco=endereco,
        tipo=tipo,
        etapa="ganhar",
        subetapa="visitante",
        acompanhamento=None,
        sem_interesse=sem_interesse,
        sem_interesse_motivo=sem_interesse_motivo,
        presencas_celula=0,
        aceitou_jesus=False,
        celula_id=None,
        lider_id=None,
        apto_lider=apto_lider,
        consentimento=consentimento,
        optout=optout,
        origem="painel",
        primeiro_contato=None,
        created_at=dt.datetime(2026, 12, 1, tzinfo=dt.UTC),
        arquivada_em=arquivada_em,
    )


def _wire(app, *, session: _ContactsSession, current_user: CurrentUser | None = None) -> TestClient:
    app.dependency_overrides[get_db] = lambda: session
    app.dependency_overrides[get_clerk_client] = lambda: FakeClerk()
    if current_user is not None:
        app.dependency_overrides[get_current_user] = lambda: current_user
    return TestClient(app)


# ---------------------------------------------------------------------------
# Permissões (POST /contacts, PATCH /contacts/{id}, GET /contacts/{id})
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("role", ["admin", "pastor", "lider_g12", "lider_consol"])
def test_create_allows_all_tenant_wide_roles(app, role: str) -> None:
    session = _ContactsSession(roles=[role])
    client = _wire(app, session=session)

    resp = client.post(
        "/contacts",
        headers=_AUTH,
        json={
            "nome": "Visitante Fictício",
            "telefone": "(00) 99999-0001",
            "email": "visitante@example.test",
            "genero": "F",
            "tipo": "visitante",
            "origem": "painel",
        },
    )

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["deduped"] is False
    assert body["contact"]["nome"] == "Visitante Fictício"
    assert body["contact"]["telefone"] == "(00) 99999-0001"
    assert body["contact"]["genero"] == "f"
    assert body["contact"]["tipo"] == "visitante"
    assert session.committed is True
    assert len(session.added) == 1
    assert session.added[0].consentimento is False
    assert session.added[0].optout is False


@pytest.mark.parametrize(
    "role", ["pastor", "lider_g12", "lider_consol", "lider_celula", "operador", "membro", "lider_mult", "secretaria"]
)
def test_update_rejects_every_non_admin_role(app, role: str) -> None:
    pessoa = _make_pessoa()
    session = _ContactsSession(roles=[role], pessoas=[pessoa])
    client = _wire(app, session=session)

    resp = client.patch(
        f"/contacts/{_PID_ACTIVE}",
        headers=_AUTH,
        json={"nome": "Tentativa Não Admin"},
    )

    assert resp.status_code == 403
    assert pessoa.nome == "Contato Fictício"
    assert session.committed is False


def test_create_and_update_require_auth(app) -> None:
    session = _ContactsSession(roles=["admin"])
    client = _wire(app, session=session)

    assert client.post("/contacts", json={"nome": "A", "telefone": "00999990001"}).status_code == 401
    assert client.patch(f"/contacts/{_PID_ACTIVE}", json={"nome": "A"}).status_code == 401


# ---------------------------------------------------------------------------
# Deduplicação canônica & pessoas arquivadas (POST e PATCH)
# ---------------------------------------------------------------------------
def test_create_ignores_archived_person_with_same_canonical_phone(app) -> None:
    """Pessoa arquivada NÃO satisfaz dedup de POST /contacts; cria nova ativa."""
    archived = _make_pessoa(
        pessoa_id=_PID_ARCHIVED,
        telefone="+55 00 99999-0001",
        arquivada_em=dt.datetime(2026, 11, 1, tzinfo=dt.UTC),
    )
    session = _ContactsSession(roles=["pastor"], pessoas=[archived])
    client = _wire(app, session=session)

    resp = client.post(
        "/contacts",
        headers=_AUTH,
        json={"nome": "Novo Cadastro Ativo", "telefone": "00999990001"},
    )

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["deduped"] is False
    assert body["contact"]["id"] != str(_PID_ARCHIVED)
    assert body["contact"]["arquivada"] is False
    assert len(session.added) == 1
    assert session.committed is True


def test_create_prefers_active_over_archived_when_both_exist(app) -> None:
    """Se arquivada e ativa compartilham o número, o dedup devolve a ativa."""
    archived = _make_pessoa(
        pessoa_id=_PID_ARCHIVED,
        nome="Antiga Arquivada",
        telefone="00999990001",
        arquivada_em=dt.datetime(2026, 11, 1, tzinfo=dt.UTC),
    )
    active = _make_pessoa(
        pessoa_id=_PID_ACTIVE,
        nome="Cadastro Ativo",
        telefone="+55 (00) 9999-0001",
    )
    session = _ContactsSession(roles=["lider_consol"], pessoas=[archived, active])
    client = _wire(app, session=session)

    resp = client.post(
        "/contacts",
        headers=_AUTH,
        json={"nome": "Tentativa Duplicada", "telefone": "5500999990001"},
    )

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["deduped"] is True
    assert body["contact"]["id"] == str(_PID_ACTIVE)
    assert body["contact"]["nome"] == "Cadastro Ativo"
    assert session.added == []


def test_update_phone_ignores_archived_person_same_tenant(app) -> None:
    """Pessoa arquivada não bloqueia edição de telefone de pessoa ativa (uq parcial)."""
    active = _make_pessoa(pessoa_id=_PID_ACTIVE, telefone="00999990001")
    archived = _make_pessoa(
        pessoa_id=_PID_ARCHIVED,
        telefone="+55 00 99999-0002",
        arquivada_em=dt.datetime(2026, 11, 1, tzinfo=dt.UTC),
    )
    session = _ContactsSession(roles=["admin"], pessoas=[active, archived])
    client = _wire(app, session=session)

    resp = client.patch(
        f"/contacts/{_PID_ACTIVE}",
        headers=_AUTH,
        json={"telefone": "00999990002"},
    )

    assert resp.status_code == 200, resp.text
    assert active.telefone == "00999990002"
    assert session.committed is True


def test_update_archived_contact_still_rejects_active_phone_collision(app) -> None:
    """P1: edição de contato arquivado recusa 409 telefone de outro contato ativo."""
    archived = _make_pessoa(
        pessoa_id=_PID_ARCHIVED,
        telefone="00999990001",
        arquivada_em=dt.datetime(2026, 11, 1, tzinfo=dt.UTC),
    )
    other_active = _make_pessoa(
        pessoa_id=_PID_OTHER,
        telefone="+55 (00) 9999-0002",
        arquivada_em=None,
    )
    session = _ContactsSession(roles=["admin"], pessoas=[archived, other_active])
    client = _wire(app, session=session)

    resp = client.patch(
        f"/contacts/{_PID_ARCHIVED}",
        headers=_AUTH,
        json={"telefone": "00999990002"},
    )

    assert resp.status_code == 409
    assert archived.telefone == "00999990001"
    assert session.committed is False


def test_update_phone_allows_reformatting_same_person_number(app) -> None:
    pessoa = _make_pessoa(pessoa_id=_PID_ACTIVE, telefone="00999990001")
    session = _ContactsSession(roles=["admin"], pessoas=[pessoa])
    client = _wire(app, session=session)

    resp = client.patch(
        f"/contacts/{_PID_ACTIVE}",
        headers=_AUTH,
        json={"telefone": "+55 (00) 99999-0001"},
    )

    assert resp.status_code == 200
    assert pessoa.telefone == "+55 (00) 99999-0001"


def test_update_phone_conflicts_on_canonical_variant_of_other_active_person(app) -> None:
    p1 = _make_pessoa(pessoa_id=_PID_ACTIVE, telefone="00999990001")
    p2 = _make_pessoa(pessoa_id=_PID_OTHER, telefone="+55 (00) 9999-0002")
    session = _ContactsSession(roles=["admin"], pessoas=[p1, p2])
    client = _wire(app, session=session)

    resp = client.patch(
        f"/contacts/{_PID_ACTIVE}",
        headers=_AUTH,
        json={"telefone": "00999990002"},
    )

    assert resp.status_code == 409
    assert p1.telefone == "00999990001"
    assert session.committed is False


def test_update_phone_maps_residual_unique_violation_to_409(app) -> None:
    pessoa = _make_pessoa(pessoa_id=_PID_ACTIVE, telefone="00999990001")
    orig = SimpleNamespace(
        pgcode="23505",
        sqlstate="23505",
        diag=SimpleNamespace(constraint_name="uq_pessoas_telefone_ativa"),
    )
    session = _ContactsSession(
        roles=["admin"],
        pessoas=[pessoa],
        flush_error=IntegrityError("update pessoas ...", {}, orig),
    )
    client = _wire(app, session=session)

    resp = client.patch(
        f"/contacts/{_PID_ACTIVE}",
        headers=_AUTH,
        json={"telefone": "00999990009"},
    )

    assert resp.status_code == 409
    assert session.rolled_back is True
    assert session.committed is False


# ---------------------------------------------------------------------------
# Contrato de edição parcial do frontend 5d1c8ba0 (null clearing + CSIM motivo)
# ---------------------------------------------------------------------------
def test_update_clears_nullable_fields_when_explicitly_null(app) -> None:
    """Alinhado a EditContactModal (5d1c8ba0): null explícito limpa o campo."""
    pessoa = _make_pessoa(
        email="antigo@example.test",
        genero="f",
        faixa_etaria="adulto",
        endereco="Rua A, 1",
        tipo="visitante",
    )
    session = _ContactsSession(roles=["admin"], pessoas=[pessoa])
    client = _wire(app, session=session)

    resp = client.patch(
        f"/contacts/{_PID_ACTIVE}",
        headers=_AUTH,
        json={
            "email": None,
            "genero": None,
            "faixaEtaria": None,
            "endereco": None,
            "tipo": None,
        },
    )

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["email"] is None
    assert body["genero"] is None
    assert body["tipo"] is None
    assert pessoa.email is None
    assert pessoa.genero is None
    assert pessoa.faixa_etaria is None
    assert pessoa.endereco is None
    assert pessoa.tipo is None
    assert session.committed is True


def test_update_changes_and_clears_csim_motivo_without_resending_sem_interesse(app) -> None:
    """EditContactModal (5d1c8ba0) só envia semInteresseMotivo quando semInteresse não mudou."""
    pessoa = _make_pessoa(sem_interesse=True, sem_interesse_motivo="empresa")
    session = _ContactsSession(roles=["admin"], pessoas=[pessoa])
    client = _wire(app, session=session)

    resp = client.patch(
        f"/contacts/{_PID_ACTIVE}",
        headers=_AUTH,
        json={"semInteresseMotivo": "mudou de cidade"},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["semInteresse"] is True
    assert resp.json()["semInteresseMotivo"] == "mudou de cidade"
    assert pessoa.sem_interesse_motivo == "mudou de cidade"

    resp_clear = client.patch(
        f"/contacts/{_PID_ACTIVE}",
        headers=_AUTH,
        json={"semInteresseMotivo": None},
    )
    assert resp_clear.status_code == 200, resp_clear.text
    assert resp_clear.json()["semInteresseMotivo"] is None
    assert pessoa.sem_interesse_motivo is None


def test_update_ignores_csim_motivo_when_person_is_not_csim(app) -> None:
    pessoa = _make_pessoa(sem_interesse=False, sem_interesse_motivo=None)
    session = _ContactsSession(roles=["admin"], pessoas=[pessoa])
    client = _wire(app, session=session)

    resp = client.patch(
        f"/contacts/{_PID_ACTIVE}",
        headers=_AUTH,
        json={"semInteresseMotivo": "motivo indevido"},
    )
    assert resp.status_code == 200
    assert pessoa.sem_interesse is False
    assert pessoa.sem_interesse_motivo is None


@pytest.mark.parametrize(
    "payload",
    [
        {"nome": None},
        {"telefone": None},
        {"nome": "   "},
        {"telefone": "   "},
        {"telefone": "---"},
        {"genero": "outro"},
        {"tipo": "lider"},
    ],
)
def test_update_rejects_invalid_or_explicit_null_required_fields(app, payload: dict) -> None:
    pessoa = _make_pessoa()
    session = _ContactsSession(roles=["admin"], pessoas=[pessoa])
    client = _wire(app, session=session)

    resp = client.patch(f"/contacts/{_PID_ACTIVE}", headers=_AUTH, json=payload)

    assert resp.status_code == 422
    assert session.committed is False


def test_update_tipo_null_remains_visible_in_all_view(app) -> None:
    """tipo=null é previsto em EditContactModal e não exclui o contato da visão all."""
    pessoa = _make_pessoa(tipo="visitante")
    session = _ContactsSession(roles=["admin"], pessoas=[pessoa])
    client = _wire(app, session=session)

    upd = client.patch(f"/contacts/{_PID_ACTIVE}", headers=_AUTH, json={"tipo": None})
    assert upd.status_code == 200
    assert upd.json()["tipo"] is None

    # Confirma que GET /contacts?view=all devolve o contato com tipo=None.
    class _ListSession(_ContactsSession):
        def execute(self, statement, params=None) -> _Result:
            sql = str(statement).lower()
            if "count(" in sql and "pessoas" in sql:
                return _Result(scalar=len(self.pessoas))
            return super().execute(statement, params)

    list_session = _ListSession(roles=["pastor"], pessoas=[pessoa])
    list_client = _wire(app, session=list_session)
    list_resp = list_client.get("/contacts?view=all", headers=_AUTH)
    assert list_resp.status_code == 200, list_resp.text
    assert [item["id"] for item in list_resp.json()["items"]] == [str(_PID_ACTIVE)]
    assert list_resp.json()["items"][0]["tipo"] is None


def test_cross_tenant_isolation_on_create_detail_and_update(app) -> None:
    """Outro tenant não vaza em POST (dedup), GET {id} nem PATCH {id}."""
    church_b_person = _make_pessoa(
        pessoa_id=_PID_CHURCH_B,
        igreja_id=_IGREJA_B,
        telefone="00999990001",
        nome="Pessoa Igreja Beta",
    )
    session = _ContactsSession(roles=["admin"], pessoas=[church_b_person])
    client = _wire(app, session=session)

    # POST na Igreja A não deduplica com a Igreja B
    create_resp = client.post(
        "/contacts",
        headers=_AUTH,
        json={"nome": "Pessoa Igreja Alfa", "telefone": "00999990001"},
    )
    assert create_resp.status_code == 200, create_resp.text
    assert create_resp.json()["deduped"] is False
    assert create_resp.json()["contact"]["id"] != str(_PID_CHURCH_B)

    # GET e PATCH na Igreja A para o ID da Igreja B respondem 404 sem mutar
    assert client.get(f"/contacts/{_PID_CHURCH_B}", headers=_AUTH).status_code == 404
    assert (
        client.patch(
            f"/contacts/{_PID_CHURCH_B}",
            headers=_AUTH,
            json={"nome": "Invasão"},
        ).status_code
        == 404
    )
    assert church_b_person.nome == "Pessoa Igreja Beta"


def test_update_preserves_cap13_consent_and_optout(app) -> None:
    """Edição cadastral nunca concede consentimento nem remove opt-out."""
    pessoa = _make_pessoa(consentimento=True, optout=True)
    session = _ContactsSession(roles=["admin"], pessoas=[pessoa])
    client = _wire(app, session=session)

    resp = client.patch(
        f"/contacts/{_PID_ACTIVE}",
        headers=_AUTH,
        json={"nome": "Nome Atualizado", "email": "atualizado@example.test"},
    )

    assert resp.status_code == 200
    assert pessoa.consentimento is True
    assert pessoa.optout is True
