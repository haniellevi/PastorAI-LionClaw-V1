"""Primeiro vínculo e transferência explícita no modelo 85 descartável."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import dataclass
from threading import Event
from time import monotonic, sleep
from uuid import UUID

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, text
from sqlalchemy.orm import sessionmaker

from app.db.session import get_db
from app.main import create_app
from app.services.clerk import get_clerk_client
from tests import conftest_rls
from tests.test_cap07a_responsabilidades_pg17 import _TokenClerk
from tests.test_salvar_ao_mesmo_tempo_pg17 import (
    _celula,
    _conta,
    _executar,
    _igreja,
    _pessoa,
)

pytestmark = [pytest.mark.rls_integration, pytest.mark.catalog_canonical_pg17]
rls_database_url = conftest_rls.rls_database_url
_CONFLICT = {
    "detail": {
        "error": "cell_link_changed",
        "message": "O vínculo com a célula mudou. Atualize a ficha antes de continuar.",
    },
}


@pytest.fixture
def engine(rls_database_url):
    db = create_engine(rls_database_url)
    try:
        with db.connect() as connection:
            assert connection.execute(
                text("""
                select starts_with(current_database(), 'lab268_vinculo_manual_'),
                       inet_server_addr() is null,
                       current_setting('server_version_num')::int / 10000,
                       not rolsuper and rolbypassrls,
                       (select count(*) from public.schema_migrations),
                       to_regclass('public.celula_visita_ficha') is null,
                       to_regclass('public.celula_visita_tentativa') is null
                from pg_roles where rolname = current_user
            """)
            ).one() == (True, True, 17, True, 85, True, True)
        yield db
    finally:
        db.dispose()


@pytest.fixture
def api(engine):
    sessions = sessionmaker(engine, autoflush=False, expire_on_commit=False)

    def db():
        with sessions() as session:
            yield session

    app = create_app()
    app.dependency_overrides[get_db] = db
    app.dependency_overrides[get_clerk_client] = _TokenClerk
    return app, sessions


@dataclass
class Scenario:
    church: UUID
    person: UUID
    a: UUID
    b: UUID
    admin: dict
    pastor: dict
    leader: dict

    @property
    def contact(self):
        return f"/contacts/{self.person}"


def _scenario(engine):
    church = _igreja(engine)
    person, leader_a, leader_b = [_pessoa(engine, church) for _ in range(3)]
    _executar(
        engine,
        """
        update pessoas set tipo='visitante', etapa='ganhar',
               subetapa='visitante', acompanhamento='em_andamento' where id=:person
        """,
        person=person,
    )
    for kind in ("conectar_celula", "atendimento"):
        _queue(engine, church, person, kind)
    return Scenario(
        church,
        person,
        _celula(engine, church, leader_a),
        _celula(engine, church, leader_b),
        _conta(engine, church, "admin", pessoa=_pessoa(engine, church)),
        _conta(engine, church, "pastor", pessoa=_pessoa(engine, church)),
        _conta(engine, church, "lider_celula", pessoa=leader_a),
    )


def _queue(engine, church, person, kind="conectar_celula"):
    return _executar(
        engine,
        """
        insert into work_queue_items(igreja_id, pessoa_id, tipo, titulo, status)
        values (:church, :person, :kind, 'Pendência fictícia', 'aberto')
        returning id::text
        """,
        church=church,
        person=person,
        kind=kind,
    )[0][0]


_SNAPSHOT = text("""
    select d.celula_id::text as cell, d.tipo, d.subetapa, d.acompanhamento,
           coalesce((select jsonb_agg(to_jsonb(m) order by m.id)
                     from celula_membro m where m.pessoa_id=d.id), '[]') as membership,
           coalesce((select jsonb_agg(to_jsonb(q) order by q.id)
                     from work_queue_items q where q.pessoa_id=d.id), '[]') as queue,
           coalesce((select jsonb_agg(to_jsonb(e) order by e.id)
                     from celula_membro_evento e where e.pessoa_id=d.id), '[]') as history
    from pessoas d where d.id=:person
""")


def _snapshot(engine, scenario):
    with engine.connect() as connection:
        return connection.execute(_SNAPSHOT, {"person": scenario.person}).one()


def _link(client, scenario, actor, cell):
    return client.post(
        f"{scenario.contact}/cell",
        headers=actor["headers"],
        json={"celulaId": str(cell)},
    )


def _assert_first_link(state, cell):
    assert (state.cell, state.tipo, state.subetapa, state.acompanhamento) == (
        str(cell),
        "membro",
        "consolidado",
        "consolidado",
    )
    assert [(entry["celula_id"], entry["ativo"]) for entry in state.membership] == [
        (str(cell), True)
    ]
    assert {entry["tipo"]: entry["status"] for entry in state.queue} == {
        "conectar_celula": "resolvido",
        "atendimento": "aberto",
    }
    assert state.history == []


def test_vinculo_antigo_de_admin_recusa_destino_diferente_sem_escrever(engine, api):
    app, _ = api
    scenario = _scenario(engine)
    with closing(TestClient(app)) as client:
        before = client.get(scenario.contact, headers=scenario.admin["headers"])
        assert before.status_code == 200 and before.json()["celulaId"] is None
        assert _link(client, scenario, scenario.pastor, scenario.b).status_code == 200
        _assert_first_link(_snapshot(engine, scenario), scenario.b)
        # Outra pendência de conexão aberta permite detectar baixa indevida
        # mesmo depois de o primeiro vínculo já ter resolvido a pendência original.
        new_item = _queue(engine, scenario.church, scenario.person)
        bound = _snapshot(engine, scenario)
        response = _link(client, scenario, scenario.admin, scenario.a)
        assert response.status_code == 409, response.status_code
        assert response.json() == _CONFLICT
        assert _snapshot(engine, scenario) == bound
        assert (
            next(item for item in bound.queue if item["id"] == new_item)["status"]
            == "aberto"
        )


@pytest.mark.parametrize("winner", ["admin", "pastor"])
def test_primeiro_vinculo_e_repeticao_preservam_o_contrato(engine, api, winner):
    app, _ = api
    scenario = _scenario(engine)
    actor = getattr(scenario, winner)
    with closing(TestClient(app)) as client:
        first = _link(client, scenario, actor, scenario.a)
        assert first.status_code == 200 and first.json()["celulaId"] == str(scenario.a)
        linked = _snapshot(engine, scenario)
        _assert_first_link(linked, scenario.a)
        retry = _link(client, scenario, actor, scenario.a)
        assert retry.status_code == 200 and retry.json()["celulaId"] == str(scenario.a)
        assert _snapshot(engine, scenario) == linked


def test_lider_e_pastor_preservam_as_recusas_de_permissao(engine, api):
    app, _ = api
    scenario = _scenario(engine)
    with closing(TestClient(app)) as client:
        initial = _snapshot(engine, scenario)
        assert _link(client, scenario, scenario.leader, scenario.a).status_code == 403
        assert _snapshot(engine, scenario) == initial
        assert _link(client, scenario, scenario.admin, scenario.b).status_code == 200
        linked = _snapshot(engine, scenario)
        forbidden = _link(client, scenario, scenario.pastor, scenario.a)
        assert forbidden.status_code == 403
        assert forbidden.json() == {
            "detail": "Apenas um administrador pode transferir alguém de célula"
        }
        assert _snapshot(engine, scenario) == linked


@pytest.mark.parametrize(
    ("canonical", "mirror"),
    [(None, "b"), ("b", None), ("b", "a"), ("a", "b")],
)
def test_vinculo_recusa_outro_destino_em_qualquer_fonte(engine, api, canonical, mirror):
    app, _ = api
    scenario = _scenario(engine)
    if canonical:
        _executar(
            engine,
            """
            insert into celula_membro(igreja_id, pessoa_id, celula_id, ativo, papel)
            values (:church, :person, :cell, true, 'membro')
        """,
            church=scenario.church,
            person=scenario.person,
            cell=getattr(scenario, canonical),
        )
    _executar(
        engine,
        "update pessoas set celula_id=:cell where id=:person",
        person=scenario.person,
        cell=getattr(scenario, mirror) if mirror else None,
    )
    before = _snapshot(engine, scenario)
    with closing(TestClient(app)) as client:
        response = _link(client, scenario, scenario.admin, scenario.a)
    assert response.status_code == 409 and response.json() == _CONFLICT
    assert _snapshot(engine, scenario) == before


def test_transferencia_explicita_permanece_auditada_para_admin_e_pastor(engine, api):
    app, _ = api
    scenario = _scenario(engine)
    with closing(TestClient(app)) as client:
        assert _link(client, scenario, scenario.admin, scenario.a).status_code == 200
        for actor, source, target in (
            (scenario.admin, scenario.a, scenario.b),
            (scenario.pastor, scenario.b, scenario.a),
        ):
            response = client.post(
                f"/cells/{source}/membros/transferir",
                headers=actor["headers"],
                json={
                    "pessoaId": str(scenario.person),
                    "celula_destino_id": str(target),
                    "motivo": "Transferência fictícia",
                },
            )
            assert response.status_code == 201
            state = _snapshot(engine, scenario)
            assert state.cell == str(target)
            assert [row["celula_id"] for row in state.membership if row["ativo"]] == [
                str(target)
            ]
            assert any(
                row["acao"] == "transferido"
                and row["celula_origem_id"] == str(source)
                and row["celula_destino_id"] == str(target)
                and row["actor_id"] == str(actor["pessoa"])
                for row in state.history
            )
        assert len(state.history) == 2


@pytest.mark.parametrize("same_destination", [False, True])
def test_post_concorrente_reevalua_apos_trava_da_pessoa(engine, api, same_destination):
    app, sessions = api
    scenario = _scenario(engine)
    waiting, release = Event(), Event()
    first_state = []

    @event.listens_for(sessions, "before_commit")
    def hold_first(session):
        if not waiting.is_set():
            pid = session.scalar(text("select pg_backend_pid()"))
            state = session.execute(_SNAPSHOT, {"person": scenario.person}).one()
            first_state.append((pid, state))
            waiting.set()
            assert release.wait(12)

    def post(actor, destination):
        with closing(TestClient(app)) as client:
            return _link(client, scenario, actor, destination)

    with ThreadPoolExecutor(max_workers=2) as pool:
        winner = pool.submit(post, scenario.pastor, scenario.b)
        try:
            assert waiting.wait(5)
            pid, pending_state = first_state[0]
            _assert_first_link(pending_state, scenario.b)
            assert _snapshot(engine, scenario).cell is None
            competing_cell = scenario.b if same_destination else scenario.a
            competing = pool.submit(post, scenario.admin, competing_cell)
            deadline = monotonic() + 5
            while not _executar(
                engine,
                """
                select 1 from pg_stat_activity where :pid = any(pg_blocking_pids(pid))
            """,
                pid=pid,
            ):
                assert not competing.done() and monotonic() < deadline
                sleep(0.02)
        finally:
            release.set()
        assert winner.result(timeout=10).status_code == 200
        response = competing.result(timeout=10)
        if same_destination:
            assert response.status_code == 200 and response.json()["celulaId"] == str(
                scenario.b
            )
        else:
            assert response.status_code == 409 and response.json() == _CONFLICT
        assert _snapshot(engine, scenario) == pending_state
