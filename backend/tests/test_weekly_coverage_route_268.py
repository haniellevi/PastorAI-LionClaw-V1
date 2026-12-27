import datetime as dt
from uuid import uuid4

from app.deps import CurrentUser, get_current_user
from app.routers import reports
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.dialects.postgresql import dialect


def test_weekly_coverage_uses_exact_slot_and_limits_leader_scope(monkeypatch):
    tenant, actor, cell = uuid4(), uuid4(), uuid4()
    slot = dt.datetime(2026, 12, 30, 23, 0, 30, 1, tzinfo=dt.UTC)
    created = slot - dt.timedelta(microseconds=1)
    now = created

    class Session:
        def execute(self, statement):
            compiled = statement.compile(dialect=dialect())
            sql = str(compiled)
            assert list(compiled.params.values()).count(tenant) == 3
            assert "celulas.lider_id =" in sql
            assert "celula_reuniao.igreja_id =" in sql
            assert "app_users.igreja_id =" in sql
            assert "LIMIT" not in sql
            return [(cell, "Célula fictícia", created, *([None] * 5))]

    app = FastAPI()
    app.include_router(reports.router)
    app.dependency_overrides[reports.get_db] = Session
    app.dependency_overrides[get_current_user] = lambda: CurrentUser(
        str(actor), "ficticio", str(tenant), "fixture@example.invalid", "Fictício"
    )
    localize = reports.now_in_sao_paulo
    monkeypatch.setattr(
        reports, "now_in_sao_paulo", lambda value=None: localize(value or now)
    )
    client = TestClient(app)
    url = "/reports/weekly-coverage"
    assert client.get(url).status_code == 200

    evidence = (slot, None)
    declarations = ()

    def read(key, born, reference):
        assert key == reports.WeeklyDeclaration(
            tenant, cell, slot.date() - dt.timedelta(days=2)
        )
        assert born == created and reference == now
        return evidence

    app.dependency_overrides[reports.weekly_schedule_reader] = lambda: read
    app.dependency_overrides[reports.weekly_declarations] = lambda: declarations
    assert client.get(url).json()["sem_reuniao"] == []
    now = slot
    assert client.get(url).json()["sem_reuniao"][0]["agenda"] == {
        "data_prevista": "2026-12-30",
        "horario_indefinido": False,
    }
    evidence = (None, "history_unverified")
    unknown = client.get(url).json()
    assert unknown["sem_reuniao"] == []
    assert unknown["historico_agenda_desconhecido"][0]["celula_id"] == str(cell)
    evidence = (None, "schedule_missing")
    assert client.get(url).json()["sem_reuniao"][0]["agenda"]["horario_indefinido"]

    declarations = (reports.WeeklyDeclaration(tenant, cell, dt.date(2026, 12, 28)),)
    result = client.get(url).json()
    assert result["sem_reuniao"] == []
    assert result["ausencias_declaradas"] == [
        {"celula_id": str(cell), "celula_nome": "Célula fictícia"}
    ]
    assert client.get("/reports").status_code == 403
    assert client.get(url, params={"semana": "2027-W01"}).status_code == 422
