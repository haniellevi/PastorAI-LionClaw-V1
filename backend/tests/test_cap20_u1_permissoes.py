"""U1 offline: permissões editoriais, audiência, isolamento e vigência.

Dados fictícios em memória; nenhum SQL é executado. O dublê responde pelas
chaves (igreja, usuário, documento) que o serviço envia, então estes casos
provam as decisões em Python e os parâmetros emitidos. Filtro real de SQL,
RLS, grants e locks ficam em ``test_cap20_u1_pg17.py``.
"""
from contextlib import nullcontext
from datetime import date
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy.exc import DBAPIError

from app.routers import conhecimento as api
from app.services import conhecimento as service
from app.services import conhecimento_editorial as editorial

ROLES = ["admin", "pastor", "lider_g12", "lider_consol", "lider_celula",
         "lider_mult", "operador", "membro"]
KINDS = ["criar", "editar", "enviar-revisao", "revisar", "publicar", "revogar"]


class Igrejas:
    """Cadastro fictício de duas igrejas, consultado pelos parâmetros emitidos."""

    def __init__(self):
        self.users, self.docs, self.versions, self.receipts = {}, {}, {}, {}
        self.assignments, self.statements = [], []
        self.a, self.b = uuid4(), uuid4()

    def user(self, tenant, *roles, status="ativo", member=False, person=None):
        uid = uuid4()
        self.users[uid] = dict(t=tenant, roles=set(roles), status=status,
                               member=member, person=person or uuid4())
        return uid

    def assign(self, uid):
        self.assignments.append(dict(t=self.users[uid]["t"], person=self.users[uid]["person"]))

    def document(self, tenant, responsible, *, estado="rascunho", publicos=()):
        did, vid = uuid4(), uuid4()
        published = estado == "publicada"
        self.docs[did] = dict(id=did, t=tenant, responsavel_id=responsible,
                              rascunho_id=None if published else vid,
                              vigente_id=vid if published else None)
        self.versions[vid] = dict(id=vid, t=tenant, d=did, estado=estado,
                                  publicos=sorted(publicos), revisada_por=None)
        return did, vid

    def rows(self, db, sql, **p):
        self.statements.append((sql, p))
        if "responsabilidades_setor" in sql:
            return [dict(pessoa_id=a["person"]) for a in self.assignments if a["t"] == p["t"]]
        u = self.users.get(p.get("u"))
        same = u is not None and u["t"] == p["t"]
        if "join user_roles" in sql:
            ok = same and u["status"] == "ativo" and u["roles"] & set(p["roles"])
            return [dict(id=p["u"])] if ok else []
        if "p.tipo=:tipo" in sql:
            return [dict(id=u["person"])] if same and u["member"] else []
        if "join pessoas p" in sql:
            return [dict(id=uid, status=x["status"]) for uid, x in self.users.items()
                    if x["t"] == p["t"] and x["person"] == p["p"]]
        if "from user_roles" in sql:
            return [dict(papel=r) for r in sorted(u["roles"])] if same else []
        if "from app_users u" in sql:
            return [dict(id=p["u"])] if same and u["status"] == "ativo" else []
        if "conhecimento_operacoes" in sql:
            found = self.receipts.get((p["t"], p["id"]))
            return [found] if found else []
        if "from conhecimento_versoes" in sql:
            v = self.versions.get(p["v"])
            return [v] if v and v["t"] == p["t"] and v["d"] == p["d"] else []
        if "from conhecimento_documentos" in sql:
            d = self.docs.get(p["d"])
            return [d] if d and d["t"] == p["t"] else []
        raise AssertionError("consulta inesperada")


@pytest.fixture
def world(monkeypatch):
    world = Igrejas()
    monkeypatch.setattr(service, "rows", world.rows)
    monkeypatch.setattr(editorial, "rows", world.rows)
    return world


def db_double():
    db = Mock()
    db.begin_nested.side_effect = lambda: nullcontext()
    return db


def writes(db):
    found = []
    for call in db.execute.call_args_list:
        sql = str(call.args[0]).strip().lower()
        if sql.startswith(("insert", "update", "delete")):
            found.append((sql, call.args[1]))
    return found


def accept_new_document(monkeypatch, world, responsible):
    """O INSERT é simulado; a leitura seguinte devolve o documento recém-criado."""
    def rows(db, sql, **p):
        if "from conhecimento_documentos" in sql:
            return [dict(id=p["d"], responsavel_id=responsible,
                         rascunho_id=None, vigente_id=None)]
        return world.rows(db, sql, **p)

    monkeypatch.setattr(editorial, "rows", rows)


def current(world, uid, roles_claimed=("admin",)):
    """Claims mentem de propósito: o serviço deve usar só os papéis vivos."""
    return SimpleNamespace(igreja_id=str(world.users[uid]["t"]), app_user_id=str(uid),
                           roles=frozenset(roles_claimed))


def payload(kind, *, vid, responsible=None, did=None, previous=None, publicos=("papel:membro",),
            expected=None):
    op = uuid4()
    snapshot = dict(operacao_id=op, versao_id=vid, conteudo="Texto fictício",
                    origem="Origem fictícia", publicos=list(publicos))
    if kind == "criar":
        return api.CriarInput(**snapshot, id=did, titulo="Título", assunto="Assunto",
                              responsavel_id=responsible)
    if kind == "editar":
        return api.EditarInput(**snapshot, anterior_id=previous)
    if kind == "publicar":
        return api.PublicarInput(operacao_id=op, versao_id=vid, publicos=list(publicos),
                                 vigente_esperada_id=expected)
    return api.AcaoInput(operacao_id=op, versao_id=vid)


def act(world, uid, kind, did, vid, **extra):
    db = db_double()
    body = payload(kind, vid=vid, did=did, previous=vid,
                   responsible=extra.pop("responsible", uid), **extra)
    return db, lambda: editorial.executar(db, current(world, uid), kind, did, body)


def denied(call, status=403):
    with pytest.raises(HTTPException) as error:
        call()
    assert error.value.status_code == status
    return error.value.detail


# --- Permissões editoriais ----------------------------------------------------
@pytest.mark.parametrize("kind", KINDS)
@pytest.mark.parametrize("role", [r for r in ROLES if r not in {"admin", "pastor"}] + [None])
def test_reader_roles_cannot_do_any_editorial_action(world, role, kind):
    uid = world.user(world.a, *([role] if role else []))
    did, vid = world.document(world.a, uid, estado="em_revisao", publicos=["papel:membro"])
    db, call = act(world, uid, kind, did, vid)
    denied(call)
    assert not db.execute.called


@pytest.mark.parametrize("kind", ["publicar", "revogar"])
def test_pastor_with_responsibility_cannot_publish_or_revoke(world, kind):
    uid = world.user(world.a, "pastor")
    world.assign(uid)
    did, vid = world.document(world.a, uid, estado="em_revisao", publicos=["papel:membro"])
    db, call = act(world, uid, kind, did, vid)
    denied(call)
    assert not db.execute.called


@pytest.mark.parametrize("kind", KINDS)
def test_pastor_without_current_responsibility_is_denied(world, kind):
    uid = world.user(world.a, "pastor")
    did, vid = world.document(world.a, uid)
    db, call = act(world, uid, kind, did, vid)
    denied(call)
    assert not db.execute.called


@pytest.mark.parametrize("kind", ["editar", "enviar-revisao", "revisar"])
def test_pastor_cannot_touch_a_document_of_another_area(world, kind):
    pastor, other = world.user(world.a, "pastor"), world.user(world.a, "pastor")
    world.assign(pastor)
    did, vid = world.document(world.a, other, estado="em_revisao")
    db, call = act(world, pastor, kind, did, vid)
    denied(call)
    assert writes(db) == []


def test_pastor_cannot_propose_for_another_responsible(world):
    pastor, other = world.user(world.a, "pastor"), world.user(world.a, "pastor")
    world.assign(pastor)
    db, call = act(world, pastor, "criar", uuid4(), uuid4(), responsible=other)
    denied(call)
    assert writes(db) == []


@pytest.mark.parametrize("case", ["other_church", "reader", "inactive", "null_status"])
def test_admin_cannot_name_an_ineligible_responsible(world, case):
    admin = world.user(world.a, "admin")
    responsible = {
        "other_church": lambda: world.user(world.b, "pastor"),
        "reader": lambda: world.user(world.a, "membro"),
        "inactive": lambda: world.user(world.a, "pastor", status="inativo"),
        "null_status": lambda: world.user(world.a, "pastor", status=None),
    }[case]()
    db, call = act(world, admin, "criar", uuid4(), uuid4(), responsible=responsible)
    denied(call, 422)
    assert writes(db) == []


# --- P2 estrito: só status 'ativo' --------------------------------------------
@pytest.mark.parametrize("status", [None, "", "inativo", "revogado", "pendente", "Ativo"])
@pytest.mark.parametrize("role", ["admin", "pastor", "membro"])
def test_non_active_status_loses_write_and_read(world, status, role):
    uid = world.user(world.a, role, status=status)
    world.assign(uid)
    did, vid = world.document(world.a, uid, estado="publicada", publicos=["papel:" + role])
    db, call = act(world, uid, "editar", did, vid)
    assert denied(call) == "Acesso indisponível"
    assert not db.execute.called
    assert service.versoes_legiveis(db, current(world, uid), [vid]) == set()


@pytest.mark.parametrize("status", [None, "revogado", "pendente"])
def test_linked_pastor_needs_explicit_active_status(world, status):
    uid = world.user(world.a, "pastor", status=status)
    world.assign(uid)
    assert not service.editor_autorizado(db_double(), world.a, uid, {"pastor"})


def test_live_account_queries_require_active_status_without_null_fallback(world, monkeypatch):
    admin = world.user(world.a, "admin")
    accept_new_document(monkeypatch, world, admin)
    db, call = act(world, admin, "criar", uuid4(), uuid4())
    call()
    account = [sql for sql, _ in world.statements
               if sql.lstrip().startswith("select u.id from app_users u")]
    assert len(account) == 2  # ator e responsável
    for sql in account:
        assert "u.status='ativo'" in sql and "status is null" not in sql.lower()


# --- Vigência da responsabilidade (contrato R4) -------------------------------
def test_vigencia_query_uses_church_day_and_ignores_annulled(world, monkeypatch):
    today = date(2026, 12, 16)
    monkeypatch.setattr(service, "hoje_da_igreja", lambda: today)
    uid = world.user(world.a, "pastor")
    world.assign(uid)
    assert service.editor_autorizado(db_double(), world.a, uid, {"pastor"})
    sql, params = next(s for s in world.statements if "responsabilidades_setor" in s[0])
    assert params == dict(t=world.a, em=today)
    for clause in ("igreja_id=:t", "setor='conhecimento_oficial'", "anulada_em is null",
                   "inicio<=:em", "fim is null or fim>:em", "for share"):
        assert clause in sql


def test_vigencia_is_rechecked_on_every_call(world):
    uid = world.user(world.a, "pastor")
    did, vid = world.document(world.a, uid)
    world.assign(uid)
    _, call = act(world, uid, "enviar-revisao", did, vid)
    call()
    world.assignments.clear()  # anulação/encerramento entre duas operações
    db, call = act(world, uid, "revisar", did, vid)
    denied(call)
    assert not db.execute.called


def test_responsibility_of_another_church_gives_nothing(world):
    mine = world.user(world.a, "pastor")
    theirs = world.user(world.b, "pastor", person=world.users[mine]["person"])
    world.assign(theirs)
    assert not service.editor_autorizado(db_double(), world.a, mine, {"pastor"})


def test_admin_does_not_depend_on_responsibility_table(world):
    uid = world.user(world.a, "admin")
    db = db_double()
    assert service.editor_autorizado(db, world.a, uid, {"admin"})
    assert not db.begin_nested.called and world.statements == []


@pytest.mark.parametrize("code, denies", [
    ("42P01", True), ("42703", True), ("42501", False), ("40001", False), ("57014", False),
])
@pytest.mark.parametrize("attribute", ["sqlstate", "pgcode"])
def test_only_missing_schema_is_turned_into_denial(monkeypatch, code, denies, attribute):
    original = type("DriverError", (Exception,), {attribute: code})()

    def rows(db, sql, **params):
        raise DBAPIError("fictitious", {}, original)

    monkeypatch.setattr(service, "rows", rows)
    if denies:
        assert not service.editor_autorizado(db_double(), uuid4(), uuid4(), {"pastor"})
    else:
        with pytest.raises(DBAPIError):
            service.editor_autorizado(db_double(), uuid4(), uuid4(), {"pastor"})


def test_editorial_and_responsibility_reads_agree_after_annulment_exists(monkeypatch):
    """Divergência de base: só vale onde o serviço de Responsabilidades já tem R4."""
    from app.services import responsabilidades

    captured = []
    monkeypatch.setattr(responsabilidades, "_rows",
                        lambda db, sql, **p: captured.append(sql) or [])
    responsabilidades.vigentes_em(None, igreja_id=uuid4(), em=date(2026, 12, 16))
    if "anulada_em" not in captured[0]:
        pytest.skip("base anterior ao R4: vigentes_em ainda não conhece anulação")
    for clause in ("anulada_em is null", "inicio<=:em", "fim is null or fim>:em"):
        assert clause in captured[0]


# --- Audiência ----------------------------------------------------------------
@pytest.mark.parametrize("role", ROLES)
@pytest.mark.parametrize("member", [False, True])
def test_audiences_come_from_live_roles_and_person_type(world, role, member):
    uid = world.user(world.a, role, member=member)
    context = service.contexto_leitura(db_double(), current(world, uid))
    assert context["audiences"] == (
        ["institucional_publico", "papel:" + role] + (["membros"] if member else []))
    assert context["t"] == world.a and context["admin"] == (role == "admin")
    assert context["revisor"] == (role == "admin")


def test_visitor_only_gets_public_audience_and_queries_no_account(world):
    context = service.contexto_leitura(db_double(), service.Visitante(world.a))
    assert context == dict(t=world.a, uid=None, admin=False, revisor=False,
                           audiences=["institucional_publico"])
    assert world.statements == []


def test_batch_read_is_scoped_to_caller_church(world, monkeypatch):
    uid = world.user(world.a, "membro")
    seen = {}

    def rows(db, sql, **p):
        if "from conhecimento_versoes v" in sql:
            seen.update(sql=sql, p=p)
            return []
        return world.rows(db, sql, **p)

    monkeypatch.setattr(service, "rows", rows)
    foreign = uuid4()
    assert not service.pode_ler(db_double(), current(world, uid), foreign)
    assert seen["p"]["t"] == world.a and seen["p"]["ids"] == [foreign]
    assert "v.igreja_id=:t" in seen["sql"] and "d.igreja_id=v.igreja_id" in seen["sql"]
    assert "d.vigente_id=v.id" in seen["sql"] and "v.publicos &&" in seen["sql"]


@pytest.mark.parametrize("viewer, sees_provenance", [
    ("admin", True), ("area_pastor", True), ("other_pastor", False), ("membro", False),
])
def test_reading_strips_editorial_fields_outside_the_area(monkeypatch, viewer, sees_provenance):
    tenant, uid, did, vid = (uuid4() for _ in range(4))
    monkeypatch.setattr(editorial, "pode_ler", lambda db, user, v: True)
    monkeypatch.setattr(editorial, "contexto_leitura", lambda db, user: dict(
        t=tenant, uid=uid, admin=viewer == "admin",
        revisor=viewer in {"area_pastor", "other_pastor"}, audiences=[]))
    fields = ("documento_id", "revisada_em", "revisada_por", "autor_id",
              "aprovador_id", "aprovada_em")

    def rows(db, sql, **p):
        assert p["t"] == tenant
        if "join conhecimento_documentos" in sql:
            return [dict({f: did for f in fields}, id=vid, conteudo="fictício",
                         publicos=["papel:membro", "papel:pastor"])]
        return [dict(id=did)] if viewer == "area_pastor" else []

    monkeypatch.setattr(editorial, "rows", rows)
    result = editorial.ler(None, SimpleNamespace(igreja_id=str(tenant)), vid)
    assert [f in result for f in fields] == [sees_provenance] * len(fields)
    assert bool(result["publicos"]) is sees_provenance


def test_revocation_between_check_and_hydration_hides_content(monkeypatch):
    answers = iter([True, False])
    monkeypatch.setattr(editorial, "pode_ler", lambda db, user, v: next(answers))
    monkeypatch.setattr(editorial, "rows",
                        lambda db, sql, **p: [dict(conteudo="não pode sair")])
    denied(lambda: editorial.ler(None, SimpleNamespace(igreja_id=str(uuid4())), uuid4()), 404)


@pytest.mark.parametrize("viewer", ["reader", "area_pastor_draft"])
def test_panel_hides_editorial_metadata(monkeypatch, viewer):
    tenant, uid, did, vid = (uuid4() for _ in range(4))
    pastor = viewer == "area_pastor_draft"
    monkeypatch.setattr(editorial, "contexto_leitura", lambda db, user: dict(
        t=tenant, uid=uid, admin=False, revisor=pastor, audiences=["papel:membro"]))
    monkeypatch.setattr(editorial, "versoes_legiveis",
                        lambda db, user, ids: set() if pastor else {vid})

    def rows(db, sql, **p):
        assert p["t"] == tenant
        if "numeradas" in sql:
            return [dict(id=vid, documento_id=did, responsavel_id=uid if pastor else uuid4(),
                         vigente_id=None if pastor else vid, rascunho_id=vid if pastor else None,
                         vigente_numero=7, numero=7,
                         estado="rascunho" if pastor else "publicada",
                         publicos=["papel:membro", "papel:pastor"], criada_em=None,
                         publicada_em=None, revisada_em=None)]
        return [dict(id=did, titulo="Título", assunto="Assunto", total_versoes=7)]

    monkeypatch.setattr(editorial, "rows", rows)
    panel = editorial.painel(None, None)
    if pastor:
        assert panel["documentos"] == []
        assert panel["pendentes"] == [dict(documento_id=did, versao_id=vid)]
        return
    assert not panel["pode_criar"] and panel["responsavel_id"] is None
    doc = panel["documentos"][0]
    assert doc["vigente_id"] is None and doc["vigente_numero"] == 1
    assert not doc["pode_excluir"] and "total_versoes" not in doc
    version = doc["versoes"][0]
    assert version["numero"] == 1 and version["publicos"] == [] and version["acoes"] == []
    assert "revisada_em" not in version


# --- Isolamento entre igrejas -------------------------------------------------
@pytest.mark.parametrize("kind", [k for k in KINDS if k != "criar"])
def test_admin_cannot_reach_a_document_of_another_church(world, kind):
    admin = world.user(world.a, "admin")
    did, vid = world.document(world.b, world.user(world.b, "admin"),
                              estado="em_revisao", publicos=["papel:membro"])
    db, call = act(world, admin, kind, did, vid)
    denied(call, 404)
    assert writes(db) == []


def test_version_of_another_document_is_not_accepted(world):
    admin = world.user(world.a, "admin")
    did, _ = world.document(world.a, admin, estado="em_revisao")
    _, other_vid = world.document(world.a, admin, estado="em_revisao")
    db, call = act(world, admin, "revogar", did, other_vid)
    denied(call, 404)
    assert writes(db) == []


@pytest.mark.parametrize("kind", KINDS)
def test_every_read_write_and_lock_carries_the_caller_church(world, monkeypatch, kind):
    admin = world.user(world.a, "admin")
    if kind == "criar":
        did, vid = uuid4(), uuid4()
        accept_new_document(monkeypatch, world, admin)
    else:
        estado = "rascunho" if kind in {"editar", "enviar-revisao"} else "em_revisao"
        did, vid = world.document(world.a, admin, estado=estado, publicos=["papel:membro"])
    db, call = act(world, admin, kind, did, vid)
    call()
    reads = [sql for sql, _ in world.statements]
    assert reads and all("igreja_id=:t" in sql for sql in reads)
    found = writes(db)
    assert found
    for sql, params in found:
        assert params["t"] == world.a
        assert sql.startswith("insert") or "igreja_id=:t" in sql
    locks = [c.args[1]["key"] for c in db.execute.call_args_list if "advisory" in str(c.args[0])]
    assert len(locks) == 2 and all(f":{world.a}:" in key for key in locks)


def test_same_operation_id_in_another_church_is_independent(world):
    admin_a, admin_b = world.user(world.a, "admin"), world.user(world.b, "admin")
    did, vid = world.document(world.a, admin_a, estado="em_revisao")
    body = payload("revogar", vid=vid)
    world.receipts[(world.b, body.operacao_id)] = dict(
        id=body.operacao_id, documento_id=uuid4(), versao_id=uuid4(), tipo="publicar",
        ator_id=admin_b, fingerprint="0" * 64)
    db = db_double()
    result = editorial.executar(db, current(world, admin_a), "revogar", did, body)
    assert result["documento_id"] == did and writes(db)


def test_replay_by_pastor_is_blocked_after_leaving_the_area(world):
    pastor, other = world.user(world.a, "pastor"), world.user(world.a, "pastor")
    world.assign(pastor)
    did, vid = world.document(world.a, pastor)
    body = payload("enviar-revisao", vid=vid)
    db = db_double()
    editorial.executar(db, current(world, pastor), "enviar-revisao", did, body)
    sql, receipt = writes(db)[-1]
    assert "insert into conhecimento_operacoes" in sql
    world.receipts[(world.a, body.operacao_id)] = dict(
        id=receipt["id"], documento_id=did, versao_id=vid, tipo="enviar-revisao",
        ator_id=pastor, fingerprint=receipt["h"])
    world.docs[did]["responsavel_id"] = other
    denied(lambda: editorial.executar(db_double(), current(world, pastor),
                                      "enviar-revisao", did, body))


# --- Transições editoriais ----------------------------------------------------
def test_publish_replaces_previous_before_publishing_new(world):
    admin = world.user(world.a, "admin")
    did, vid = world.document(world.a, admin, estado="em_revisao", publicos=["papel:membro"])
    previous = uuid4()
    world.docs[did]["vigente_id"] = previous
    db, call = act(world, admin, "publicar", did, vid, expected=previous)
    call()
    sqls = [(sql, p) for sql, p in writes(db) if "conhecimento_operacoes" not in sql]
    assert "estado='substituida'" in sqls[0][0] and sqls[0][1]["old"] == previous
    assert "estado='publicada'" in sqls[1][0] and sqls[1][1]["v"] == vid
    assert "vigente_id=:v,rascunho_id=null" in sqls[2][0]


@pytest.mark.parametrize("kind, estado, change", [
    ("publicar", "em_revisao", "audience"),
    ("publicar", "rascunho", None),
    ("revisar", "rascunho", None),
    ("enviar-revisao", "revogada", None),
    ("enviar-revisao", "rascunho", "pointer"),
    ("editar", "rascunho", "pointer"),
])
def test_stale_or_invalid_transition_writes_nothing(world, kind, estado, change):
    admin = world.user(world.a, "admin")
    audience = ["papel:admin"] if change == "audience" else ["papel:membro"]
    did, vid = world.document(world.a, admin, estado=estado, publicos=audience)
    if change == "pointer":
        world.docs[did]["rascunho_id"] = uuid4()
    db, call = act(world, admin, kind, did, vid)
    denied(call, 409)
    assert writes(db) == []


def test_revoking_an_already_revoked_version_keeps_its_provenance(world):
    admin = world.user(world.a, "admin")
    did, vid = world.document(world.a, admin, estado="revogada")
    db, call = act(world, admin, "revogar", did, vid)
    call()
    assert not any("update conhecimento_versoes" in sql for sql, _ in writes(db))
