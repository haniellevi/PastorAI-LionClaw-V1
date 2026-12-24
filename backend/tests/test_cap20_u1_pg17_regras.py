"""Quem vê e quem mexe em Conhecimento oficial, em PostgreSQL 17 (CAP20 U1).

Exige banco descartável: sem ``RLS_TEST_DATABASE_URL`` tudo é pulado (guard D5.1
do ``conftest_rls``). Reaproveita o banco modelo e os clones de
``test_cap20_u1_pg17``, com o aplicativo completo de ``create_app``: a troca do
pastor responsável passa pelas rotas reais de Responsabilidades. Dados fictícios.
"""
from __future__ import annotations

import uuid
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, text
from sqlalchemy.orm import Session, sessionmaker

from app.datas import hoje_da_igreja
from app.db.session import get_db
from app.services.billing import current_headcount_for_igreja
from app.services.clerk import get_clerk_client
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_cap07a_responsabilidades_pg17 import (
    CHURCH_A,
    PESSOA_A1,
    PESSOA_A2,
    USERS,
    _TokenClerk,
)
from tests.test_cap20_u1_pg17 import (  # noqa: F401 - fixtures reutilizadas
    _auth,
    _count,
    _create,
    engine,
    template,
)

pytestmark = pytest.mark.rls_integration

ADMIN, PASTOR, OTHER_PASTOR, MEMBER, OTHER_CHURCH = (
    "admin_a", "pastor_a", "lider_g12_a", "membro_a", "admin_b")
EVERYONE = (ADMIN, PASTOR, OTHER_PASTOR, "lider_celula_a", MEMBER, OTHER_CHURCH)
SO_ADMIN = "Só o administrador define o responsável por Conhecimento oficial."


@pytest.fixture()
def http(engine, monkeypatch):  # noqa: F811
    from app.config import get_settings
    from app.main import create_app

    monkeypatch.setattr(get_settings(), "responsabilidades_escrita_enabled", True)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False, future=True)
    application = create_app()

    def _db():
        with factory() as db:
            yield db

    application.dependency_overrides[get_db] = _db
    application.dependency_overrides[get_clerk_client] = lambda: _TokenClerk()
    return TestClient(application)


@pytest.fixture()
def sector(engine):  # noqa: F811
    """Dois pastores com ficha; só o primeiro responde pelo setor, desde ontem."""
    with engine.begin() as conn:
        conn.execute(text("insert into user_roles(igreja_id,user_id,papel) values (:t,:u,'pastor')"),
                     {"t": CHURCH_A, "u": USERS[OTHER_PASTOR][0]})
        for user, person in ((PASTOR, PESSOA_A1), (OTHER_PASTOR, PESSOA_A2)):
            conn.execute(text("update app_users set pessoa_id=:p where id=:u"),
                         {"p": person, "u": USERS[user][0]})
        return conn.scalar(text(
            "insert into responsabilidades_setor(igreja_id,pessoa_id,setor,inicio,atribuida_por) "
            "values (:t,:p,'conhecimento_oficial',:i,:u) returning id"),
            {"t": CHURCH_A, "p": PESSOA_A1, "i": hoje_da_igreja() - timedelta(days=1),
             "u": USERS[ADMIN][0]})


def _draft(http, user=ADMIN, responsible=None, publicos=("papel:membro",)):
    response, ids, _ = _create(http, user, responsible, publicos)
    assert response.status_code == 200, response.text
    return ids["id"], ids["versao_id"]


def _step(http, user, did, step, vid, **extra):
    return http.post(f"/conhecimento/documentos/{did}/{step}", headers=_auth(user),
                     json=dict(operacao_id=str(uuid.uuid4()), versao_id=vid, **extra)).status_code


def _edit(http, user, did, previous):
    vid = str(uuid.uuid4())
    return vid, _step(http, user, did, "rascunhos", vid, anterior_id=previous,
                      conteudo="Texto fictício novo", origem="Origem fictícia",
                      publicos=["papel:membro"])


def _release(http, did, vid, current=None, publicos=("papel:membro",)):
    """O administrador envia e publica."""
    assert _step(http, ADMIN, did, "enviar-revisao", vid) == 200
    assert _step(http, ADMIN, did, "publicar", vid, publicos=list(publicos),
                 vigente_esperada_id=current) == 200


def _read(http, user, vid):
    return http.get(f"/conhecimento/versoes/{vid}", headers=_auth(user)).status_code


def _readers(http, vid):
    """Quem abre a versão; para todos os outros ela não existe (404)."""
    answers = {user: _read(http, user, vid) for user in EVERYONE}
    assert set(answers.values()) <= {200, 404}
    return {user for user, status in answers.items() if status == 200}


def _panel(http, user):
    response = http.get("/conhecimento/documentos", headers=_auth(user))
    assert response.status_code == 200, response.text
    return response.json()


def _actions(http, user, did):
    """{versão: (pode_ler, ações)} do documento na lista; None se ele não aparece."""
    panel = _panel(http, user)
    assert panel["pendentes"] == []
    found = [d for d in panel["documentos"] if d["id"] == did]
    assert all(d["titulo"] == "Título fictício" for d in found)
    return {v["id"]: (v["pode_ler"], v["acoes"]) for v in found[0]["versoes"]} if found else None


def test_draft_opens_only_for_its_author_and_the_admin(http, sector):
    mine, my_draft = _draft(http, PASTOR)
    # Mesmo em nome do pastor, o rascunho é de quem escreveu.
    theirs, admin_draft = _draft(http, ADMIN, PASTOR)
    assert _readers(http, my_draft) == {ADMIN, PASTOR}
    assert _readers(http, admin_draft) == {ADMIN}
    assert _actions(http, PASTOR, mine) == {my_draft: (True, ["editar", "enviar-revisao"])}
    assert _actions(http, PASTOR, theirs) is None
    assert _edit(http, PASTOR, theirs, admin_draft)[1] == 403
    assert _step(http, PASTOR, theirs, "enviar-revisao", admin_draft) == 403
    for user, refusal in ((OTHER_PASTOR, 403), ("lider_celula_a", 403), (MEMBER, 403), (OTHER_CHURCH, 404)):
        assert _panel(http, user)["documentos"] == []
        assert _step(http, user, mine, "enviar-revisao", my_draft) == refusal
        assert _edit(http, user, mine, my_draft)[1] == refusal


def test_pastor_in_charge_handles_the_documents_of_the_admin(http, sector):
    did, v1 = _draft(http)
    assert _step(http, ADMIN, did, "enviar-revisao", v1) == 200
    assert _readers(http, v1) == {ADMIN, PASTOR}
    assert _actions(http, PASTOR, did) == {v1: (True, ["editar", "revisar"])}
    assert _step(http, PASTOR, did, "revisar", v1) == 200
    v2, status = _edit(http, PASTOR, did, v1)
    assert status == 200
    # A versão do administrador saiu de cena: continua na história, sem o texto.
    assert _actions(http, PASTOR, did) == {
        v1: (False, []), v2: (True, ["editar", "enviar-revisao"])}
    assert _step(http, PASTOR, did, "enviar-revisao", v2) == 200
    assert _step(http, PASTOR, did, "publicar", v2, publicos=["papel:membro"],
                 vigente_esperada_id=None) == 403
    assert _step(http, PASTOR, did, "revogar", v2) == 403
    assert _step(http, ADMIN, did, "publicar", v2, publicos=["papel:membro"],
                 vigente_esperada_id=None) == 200
    assert _readers(http, v2) == {ADMIN, PASTOR, MEMBER}
    assert _actions(http, PASTOR, did)[v2] == (True, ["editar"])


def test_who_takes_the_sector_inherits_it_and_who_leaves_loses_it(http, sector):
    draft_doc, draft = _draft(http, PASTOR)
    did, vid = _draft(http, PASTOR)
    assert _step(http, PASTOR, did, "enviar-revisao", vid) == 200
    today = hoje_da_igreja().isoformat()
    closed = http.post(f"/responsabilidades/{sector}/encerrar", headers=_auth(ADMIN),
                       json={"fim": today})
    assert closed.status_code == 200, closed.text
    assigned = http.post("/responsabilidades", headers=_auth(ADMIN), json={
        "pessoa_id": str(PESSOA_A2), "setor": "conhecimento_oficial", "inicio": today})
    assert assigned.status_code == 201, assigned.text

    old = _panel(http, PASTOR)
    assert old["documentos"] == [] and not old["pode_criar"]
    assert _readers(http, vid) == {ADMIN, OTHER_PASTOR}
    assert _step(http, PASTOR, did, "revisar", vid) == 403
    assert _edit(http, PASTOR, draft_doc, draft)[1] == 403
    # Herda o que está em revisão; o rascunho segue só de quem escreveu e do administrador.
    assert _step(http, OTHER_PASTOR, did, "revisar", vid) == 200
    assert _readers(http, draft) == {ADMIN}
    assert _actions(http, OTHER_PASTOR, draft_doc) is None


def test_pastor_reopens_edits_and_sends_his_draft(http, sector):
    did, v1 = _draft(http, PASTOR)
    body = http.get(f"/conhecimento/versoes/{v1}", headers=_auth(PASTOR)).json()
    assert body["conteudo"] == "Texto fictício" and body["publicos"] == ["papel:membro"]
    v2, status = _edit(http, PASTOR, did, v1)
    assert status == 200
    assert _edit(http, PASTOR, did, v1)[1] == 409  # a checagem de versão continua valendo
    # O administrador continua o texto: o documento não some da lista do autor.
    v3, status = _edit(http, ADMIN, did, v2)
    assert status == 200
    assert _actions(http, PASTOR, did) == {v1: (True, []), v2: (True, [])}
    assert _step(http, PASTOR, did, "enviar-revisao", v3) == 403
    assert _step(http, ADMIN, did, "enviar-revisao", v3) == 200
    assert _actions(http, PASTOR, did)[v3] == (True, ["editar", "revisar"])


def test_admin_reads_every_version_of_the_own_church(http, sector):
    did, v1 = _draft(http)
    _release(http, did, v1)
    # O público é só "Papel de membro": administrador e pastor responsável leem mesmo assim.
    assert _readers(http, v1) == {ADMIN, PASTOR, MEMBER}
    assert _actions(http, ADMIN, did) == {v1: (True, ["editar", "revogar"])}
    assert _actions(http, MEMBER, did) == {v1: (True, [])}
    v2, status = _edit(http, PASTOR, did, v1)
    assert status == 200
    _release(http, did, v2, current=v1)
    assert _step(http, ADMIN, did, "revogar", v2) == 200
    # Fora do ar, o texto fica com o administrador e com quem escreveu.
    for vid, state, readers in ((v1, "substituida", {ADMIN}), (v2, "revogada", {ADMIN, PASTOR})):
        body = http.get(f"/conhecimento/versoes/{vid}", headers=_auth(ADMIN)).json()
        assert body["estado"] == state and body["conteudo"].startswith("Texto fictício")
        assert _readers(http, vid) == readers


def test_withdrawn_document_can_be_edited_and_published_again(http, sector):
    did, v1 = _draft(http)
    _release(http, did, v1)
    assert _step(http, ADMIN, did, "revogar", v1) == 200
    assert _actions(http, ADMIN, did) == {v1: (True, ["editar"])}
    # O pastor não lê o texto retirado que outra pessoa escreveu: não parte dele.
    assert _actions(http, PASTOR, did) == {v1: (False, [])}
    assert _edit(http, PASTOR, did, v1)[1] == 403
    v2, status = _edit(http, ADMIN, did, v1)
    assert status == 200
    _release(http, did, v2)
    assert (_read(http, MEMBER, v1), _read(http, MEMBER, v2)) == (404, 200)

    own, v1 = _draft(http, PASTOR)
    _release(http, own, v1)
    assert _step(http, ADMIN, own, "revogar", v1) == 200
    assert _actions(http, PASTOR, own) == {v1: (True, ["editar"])}
    assert _edit(http, PASTOR, own, v1)[1] == 200


@pytest.mark.parametrize("change, member", [
    ("tipo='membro'", True), ("tipo='discipulo'", True), ("tipo='lider'", True),
    ("tipo='pastor'", True), ("tipo='visitante'", False), ("tipo='contato'", False),
    ("tipo='membro', arquivada_em=now()", False), ("tipo='membro', sem_interesse=true", False),
])
def test_members_audience_is_whoever_counts_as_member(http, engine, change, member):  # noqa: F811
    did, vid = _draft(http, publicos=("membros",))
    _release(http, did, vid, publicos=("membros",))
    with Session(engine) as db:
        others = current_headcount_for_igreja(db, CHURCH_A)
    with engine.begin() as conn:
        conn.execute(text("update app_users set pessoa_id=:p where id=:u"),
                     {"p": PESSOA_A1, "u": USERS[MEMBER][0]})
        conn.execute(text(f"update pessoas set {change} where id=:p"), {"p": PESSOA_A1})
    with Session(engine) as db:
        assert (current_headcount_for_igreja(db, CHURCH_A) > others) is member
    assert _readers(http, vid) == ({ADMIN, MEMBER} if member else {ADMIN})
    assert (_actions(http, MEMBER, did) is not None) is member


@pytest.mark.parametrize("route, answer", [
    ("versoes/{vid}", (404, {"detail": "Versão não encontrada"})), ("busca?q=fictício", (200, []))])
def test_withdrawal_in_the_middle_of_a_read_hides_the_text(http, engine, route, answer):  # noqa: F811
    did, vid = _draft(http)
    _release(http, did, vid)
    withdrawn = []

    @event.listens_for(engine, "before_cursor_execute")
    def _withdraw(conn, cursor, statement, parameters, context, executemany):
        if "v.conteudo" in statement and not withdrawn:  # permissão já conferida
            withdrawn.append(vid)
            with engine.begin() as other:
                other.execute(text(
                    "update conhecimento_versoes set estado='revogada', revogador_id=:u, "
                    "revogada_em=now() where id=:v"), {"u": USERS[ADMIN][0], "v": vid})
                other.execute(text("update conhecimento_documentos set vigente_id=null "
                                   "where id=:d"), {"d": did})

    response = http.get("/conhecimento/" + route.format(vid=vid), headers=_auth(MEMBER))
    assert (response.status_code, response.json()) == answer
    assert withdrawn == [vid]


def test_null_character_is_refused_and_a_clean_retry_works(http, engine):  # noqa: F811
    _, ids, body = _create(http)
    before = _count(engine, "conhecimento_versoes", CHURCH_A)
    body = dict(body, id=str(uuid.uuid4()), versao_id=str(uuid.uuid4()),
                operacao_id=str(uuid.uuid4()))
    refused = http.post("/conhecimento/documentos", headers=_auth(ADMIN),
                        json=dict(body, conteudo="Texto\x00colado"))
    assert refused.status_code == 422 and isinstance(refused.json()["detail"], str)
    assert _count(engine, "conhecimento_versoes", CHURCH_A) == before
    assert http.post("/conhecimento/documentos", headers=_auth(ADMIN), json=body).status_code == 200


def test_only_the_admin_changes_who_answers_for_the_sector(http, sector, engine):  # noqa: F811
    today = hoje_da_igreja().isoformat()
    wrong = {"motivo": "Lançamento na Pessoa errada"}

    def attempts(user, assignment):
        path = f"/responsabilidades/{assignment}"
        return [http.post(url, headers=_auth(user), json=body) for url, body in (
            ("/responsabilidades", {"pessoa_id": str(PESSOA_A2), "inicio": today,
                                    "setor": "conhecimento_oficial"}),
            (path + "/encerrar", {"fim": today}),
            (path + "/retificar", wrong))]

    for refused in attempts(PASTOR, sector):
        assert (refused.status_code, refused.json()) == (409, {"detail": SO_ADMIN})
    assert _panel(http, PASTOR)["pode_criar"]  # nada mudou

    # Outro setor continua com o pastor, menos a correção que o leva para Conhecimento.
    agenda = http.post("/responsabilidades", headers=_auth(PASTOR), json={
        "pessoa_id": str(PESSOA_A2), "setor": "agenda", "inicio": today})
    assert agenda.status_code == 201, agenda.text
    path = f"/responsabilidades/{agenda.json()['id']}/retificar"
    moved = http.post(path, headers=_auth(PASTOR), json=dict(wrong, correcao={
        "pessoa_id": str(PESSOA_A2), "setor": "conhecimento_oficial", "inicio": today}))
    assert (moved.status_code, moved.json()) == (409, {"detail": SO_ADMIN})
    assert http.post(path, headers=_auth(PASTOR), json=wrong).status_code == 200

    # Quem tem os dois papéis conta como administrador.
    with engine.begin() as conn:
        conn.execute(text("insert into user_roles(igreja_id,user_id,papel) values (:t,:u,'admin')"),
                     {"t": CHURCH_A, "u": USERS[OTHER_PASTOR][0]})
    taken, closed, _ = attempts(OTHER_PASTOR, sector)
    assert (taken.status_code, closed.status_code) == (409, 200)
    assert taken.json()["detail"] == "Setor já possui responsável no período"
    assert attempts(OTHER_PASTOR, sector)[0].status_code == 201
