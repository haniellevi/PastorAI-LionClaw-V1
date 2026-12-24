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
from sqlalchemy.exc import DBAPIError, OperationalError

from app.domain.conhecimento import TIPOS_PESSOA_MEMBRO
from app.routers import conhecimento as api
from app.services import conhecimento as service
from app.services import conhecimento_editorial as editorial
from app.services.billing import BILLABLE_MEMBER_TYPES

ROLES = ["admin", "pastor", "lider_g12", "lider_consol", "lider_celula",
         "lider_mult", "operador", "membro"]
KINDS = ["criar", "editar", "enviar-revisao", "revisar", "publicar", "revogar"]


class Igrejas:
    """Cadastro fictício de duas igrejas, consultado pelos parâmetros emitidos."""

    def __init__(self):
        self.users, self.docs, self.versions, self.receipts = {}, {}, {}, {}
        self.assignments, self.statements = [], []
        self.a, self.b = uuid4(), uuid4()

    def user(self, tenant, *roles, status="ativo", tipo="contato", person=None):
        uid = uuid4()
        self.users[uid] = dict(t=tenant, roles=set(roles), status=status,
                               tipo=tipo, person=person or uuid4())
        return uid

    def assign(self, uid):
        self.assignments.append(dict(t=self.users[uid]["t"], person=self.users[uid]["person"]))

    def document(self, tenant, responsible, *, estado="rascunho", publicos=(), author=None):
        did, vid = uuid4(), uuid4()
        published = estado == "publicada"
        self.docs[did] = dict(id=did, t=tenant, responsavel_id=responsible,
                              rascunho_id=None if published else vid,
                              vigente_id=vid if published else None)
        self.versions[vid] = dict(id=vid, t=tenant, d=did, estado=estado,
                                  autor_id=author or responsible,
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
        if "p.tipo" in sql:
            return [dict(id=u["person"])] if same and u["tipo"] in p["tipos"] else []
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
        if service.LEITURA_SQL in sql:  # o SQL da regra é provado em test_cap20_u1_pg17_regras.py
            wanted = p.get("ids") or [p.get("v")]
            return [dict(v) for v in self.versions.values() if v["t"] == p["t"] and v["id"] in wanted
                    and (p["admin"] or v["estado"] == "publicada" or p["revisor"]
                         and (v["estado"] == "em_revisao" or v["autor_id"] == p["uid"]))]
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


@pytest.mark.parametrize("kind", ["editar", "revisar"])
def test_pastor_in_charge_works_on_documents_named_to_others(world, kind):
    """Quem decide é a responsabilidade pelo setor, não ``responsavel_id``."""
    pastor, admin = world.user(world.a, "pastor"), world.user(world.a, "admin")
    world.assign(pastor)
    did, vid = world.document(world.a, admin, estado="em_revisao")
    db, call = act(world, pastor, kind, did, vid)
    assert call()["acao"] == kind and writes(db)


@pytest.mark.parametrize("kind", ["editar", "enviar-revisao"])
def test_pastor_cannot_use_a_draft_written_by_someone_else(world, kind):
    pastor, admin = world.user(world.a, "pastor"), world.user(world.a, "admin")
    world.assign(pastor)
    did, vid = world.document(world.a, pastor, author=admin)
    db, call = act(world, pastor, kind, did, vid)
    denied(call)
    assert writes(db) == []


@pytest.mark.parametrize("kind", ["editar", "enviar-revisao"])
def test_admin_can_take_over_the_draft_of_the_pastor(world, kind):
    pastor, admin = world.user(world.a, "pastor"), world.user(world.a, "admin")
    did, vid = world.document(world.a, pastor)
    db, call = act(world, admin, kind, did, vid)
    assert call()["acao"] == kind and writes(db)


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
def test_members_audience_uses_the_same_types_as_the_member_count():
    """Duas listas, uma regra: mudou a contagem de membros, mude o público junto."""
    assert set(TIPOS_PESSOA_MEMBRO) == set(BILLABLE_MEMBER_TYPES)


@pytest.mark.parametrize("role", ROLES)
@pytest.mark.parametrize("tipo", ["contato", "visitante", *BILLABLE_MEMBER_TYPES])
def test_audiences_come_from_live_roles_and_person_type(world, role, tipo):
    uid = world.user(world.a, role, tipo=tipo)
    member = tipo in BILLABLE_MEMBER_TYPES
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
    ("admin", True), ("pastor_in_charge", True), ("reader", False),
])
def test_reading_strips_editorial_fields_for_readers(monkeypatch, viewer, sees_provenance):
    tenant, did, vid = (uuid4() for _ in range(3))
    monkeypatch.setattr(editorial, "contexto_leitura", lambda db, user: dict(
        t=tenant, uid=uuid4(), admin=viewer == "admin", revisor=sees_provenance, audiences=[]))
    fields = ("documento_id", "revisada_em", "revisada_por", "autor_id",
              "aprovador_id", "aprovada_em")
    monkeypatch.setattr(editorial, "rows", lambda db, sql, **p: [dict(
        {f: did for f in fields}, id=vid, conteudo="fictício",
        publicos=["papel:membro", "papel:pastor"])])
    result = editorial.ler(None, None, vid)
    assert [f in result for f in fields] == [sees_provenance] * len(fields)
    assert bool(result["publicos"]) is sees_provenance


def test_reading_authorizes_and_fetches_the_text_in_one_statement(world):
    """Sem intervalo entre conferir e buscar, retirada no meio não expõe o texto."""
    uid = world.user(world.a, "membro")
    denied(lambda: editorial.ler(db_double(), current(world, uid), uuid4()), 404)
    assert editorial.buscar(db_double(), current(world, uid), "fictício") == []
    found = [s for s in world.statements if "conhecimento_versoes" in s[0]]
    assert len(found) == 2  # uma por leitura
    for sql, params in found:
        assert "v.conteudo" in sql and service.LEITURA_SQL in sql
        assert "v.igreja_id=:t" in sql and params["t"] == world.a


@pytest.mark.parametrize("role, statements", [("admin", 4), ("pastor", 6), ("membro", 4)])
def test_reads_check_permission_once_and_take_no_lock(world, role, statements):
    """Conta, papéis, ficha (e o vínculo do pastor) uma vez; depois, só o texto."""
    uid = world.user(world.a, role)
    world.assign(uid)
    _, vid = world.document(world.a, uid, estado="publicada", publicos=["papel:membro"])
    assert editorial.ler(db_double(), current(world, uid), vid)["id"] == vid
    assert len(world.statements) == statements
    assert service.versoes_legiveis(db_double(), current(world, uid), [vid]) == {vid}
    for sql, _ in world.statements:
        assert "for share" not in sql and "for update" not in sql


def panel_of(monkeypatch, *, version, revisor, admin=False, readable=True, uid=None, vigente=None):
    """Lista de uma versão só, com autorização e SQL simulados."""
    tenant, did, vid = (uuid4() for _ in range(3))
    monkeypatch.setattr(editorial, "contexto_leitura", lambda db, user: dict(
        t=tenant, uid=uid or uuid4(), admin=admin, revisor=revisor, audiences=["papel:membro"]))
    monkeypatch.setattr(editorial, "versoes_legiveis",
                        lambda db, user, ids, context: {vid} if readable else set())

    def rows(db, sql, **p):
        assert p["t"] == tenant
        if "numeradas" in sql:
            return [dict(dict(id=vid, documento_id=did, numero=7, total=7, vigente_numero=vigente,
                              publicos=["papel:membro", "papel:pastor"], criada_em=None,
                              publicada_em=None, revisada_em=None, vigente_id=vid if vigente else None,
                              rascunho_id=None if vigente else vid), **version)]
        return [dict(id=did, titulo="Título", assunto="Assunto", total_versoes=7)]

    monkeypatch.setattr(editorial, "rows", rows)
    return editorial.painel(None, None)


def test_panel_hides_editorial_metadata_from_readers(monkeypatch):
    panel = panel_of(monkeypatch, version=dict(estado="publicada", autor_id=uuid4()),
                     revisor=False, vigente=7)
    assert not panel["pode_criar"] and panel["responsavel_id"] is None
    doc = panel["documentos"][0]
    assert doc["vigente_id"] is None and doc["vigente_numero"] == 1
    assert not doc["pode_excluir"] and "total_versoes" not in doc
    version = doc["versoes"][0]
    assert version["numero"] == 1 and version["publicos"] == [] and version["acoes"] == []
    assert "revisada_em" not in version


def test_panel_gives_the_pastor_his_own_draft_back(monkeypatch):
    uid = uuid4()
    panel = panel_of(monkeypatch, version=dict(estado="rascunho", autor_id=uid),
                     revisor=True, uid=uid)
    doc = panel["documentos"][0]
    assert doc["titulo"] == "Título" and "total_versoes" not in doc
    assert doc["versoes"][0]["pode_ler"]
    assert doc["versoes"][0]["acoes"] == ["editar", "enviar-revisao"]
    assert panel["pendentes"] == []  # a tela publicada ainda lê a chave


@pytest.mark.parametrize("change, offered", [
    ({}, True), (dict(numero=6), False), (dict(rascunho_id=uuid4()), False),
    (dict(vigente_id=uuid4()), False), (dict(readable=False), False),
])
@pytest.mark.parametrize("admin", [False, True])
def test_withdrawn_document_offers_a_new_version(monkeypatch, change, offered, admin):
    """Sem vigente e sem rascunho, recomeça da versão mais recente que a pessoa lê."""
    change = dict(change)
    readable = change.pop("readable", True)
    version = dict(dict(estado="revogada", autor_id=uuid4(), rascunho_id=None), **change)
    panel = panel_of(monkeypatch, version=version, revisor=True, admin=admin, readable=readable)
    assert panel["documentos"][0]["versoes"][0]["acoes"] == (["editar"] if offered else [])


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


def test_replay_by_pastor_is_blocked_after_leaving_the_sector(world):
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

    def replay():
        return editorial.executar(db_double(), current(world, pastor), "enviar-revisao", did, body)

    world.docs[did]["responsavel_id"] = other  # deixou de decidir permissão
    assert replay()["versao_id"] == vid
    world.assignments.clear()
    denied(replay)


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


# --- Recusas que a tela precisa mostrar em texto --------------------------------
def driver_error(code):
    return OperationalError("fictitious", {}, type("DriverError", (Exception,), {"pgcode": code})())


@pytest.mark.parametrize("moment", ["from app_users u", "pg_advisory_xact_lock",
                                    "for update", "insert into conhecimento_operacoes"])
@pytest.mark.parametrize("code, answer", [("40P01", 409), ("57014", None)])
def test_lock_clash_asks_to_try_again(world, monkeypatch, moment, code, answer):
    """O banco desfez a operação (40P01): nada foi gravado e repetir resolve."""
    admin = world.user(world.a, "admin")
    did, vid = world.document(world.a, admin, estado="em_revisao")
    db, call = act(world, admin, "revogar", did, vid)

    def fail_at(sql):
        if moment in str(sql):
            raise driver_error(code)

    def rows(db, sql, **p):
        fail_at(sql)
        return world.rows(db, sql, **p)

    monkeypatch.setattr(service, "rows", rows)
    monkeypatch.setattr(editorial, "rows", rows)
    db.execute.side_effect = lambda sql, params=None: fail_at(sql)
    if answer is None:  # qualquer outro erro do banco continua sendo erro
        with pytest.raises(OperationalError):
            call()
        return
    assert denied(call, answer) == "Outra alteração estava em andamento. Tente de novo."


@pytest.fixture
def http(world):
    """Aplicativo completo, com identidade e sessão simuladas."""
    from fastapi.testclient import TestClient

    from app.db.session import get_db
    from app.deps import get_current_user
    from app.main import create_app

    app, db = create_app(), db_double()
    app.dependency_overrides[get_db] = lambda: db

    def as_user(uid):
        app.dependency_overrides[get_current_user] = lambda: current(world, uid)
        return TestClient(app), db

    return as_user


@pytest.mark.parametrize("kind, field", [
    ("criar", "titulo"), ("criar", "assunto"), ("criar", "origem"), ("criar", "conteudo"),
    ("editar", "origem"), ("editar", "conteudo"),
])
def test_null_character_is_refused_with_a_plain_message(world, http, kind, field):
    admin, reader = world.user(world.a, "admin"), world.user(world.a, "membro")
    did, vid = world.document(world.a, admin)
    body = payload(kind, vid=vid, did=did, previous=vid, responsible=admin).model_dump(mode="json")
    body[field] = "Texto\x00colado"
    path = "/conhecimento/documentos" + (f"/{did}/rascunhos" if kind == "editar" else "")
    client, db = http(admin)
    answer = client.post(path, json=body)
    assert answer.status_code == 422
    assert isinstance(answer.json()["detail"], str)  # a tela só mostra detail em texto
    assert writes(db) == [] and not db.commit.called
    client, _ = http(reader)
    assert client.post(path, json=body).status_code == 403


@pytest.mark.parametrize("role", ["admin", "pastor", "membro"])
def test_get_routes_take_no_lock(world, http, role):
    uid = world.user(world.a, role)
    world.assign(uid)
    _, vid = world.document(world.a, uid, estado="publicada", publicos=["papel:membro"])
    client, db = http(uid)
    assert client.get(f"/conhecimento/versoes/{vid}").json()["id"] == str(vid)
    assert client.get("/conhecimento/documentos").json()["documentos"] == []
    assert client.get("/conhecimento/busca", params={"q": "fictício"}).json() == []
    assert world.statements and not db.execute.called
    for sql, _ in world.statements:
        assert "for share" not in sql and "for update" not in sql
