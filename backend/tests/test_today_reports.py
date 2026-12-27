import datetime as dt
import uuid
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import HTTPException

from app.domain.cell_meetings_schedule import now_in_sao_paulo
from app.services import today_report_access as access


@pytest.fixture
def fixture(monkeypatch):
    actor = SimpleNamespace(igreja_id=str(uuid.uuid4()), roles={"lider_celula"})
    person, cell = uuid.uuid4(), uuid.uuid4()
    reader = Mock(return_value=(actor, person))
    monkeypatch.setattr(access, "read_report_access", reader)
    db = Mock()
    db.scalars.return_value = [cell]
    return actor, cell, reader, db


@pytest.mark.parametrize(
    ("clock", "expected"),
    [("02:59:59", None), ("03:00:00", "pendente"),
     ("04:59:59", "pendente"), ("05:00:00", "atrasado")],
)
def test_clock_and_week_boundary(fixture, clock, expected):
    actor, cell, reader, db = fixture
    now = now_in_sao_paulo(dt.datetime.fromisoformat(f"2026-12-28T{clock}+00:00"))
    db.execute.return_value = [
        (uuid.uuid4(), dt.date(2026, 12, 28), "00:00", "realizada", "pendente", cell),
        (uuid.uuid4(), dt.date(2026, 12, 28), None, "realizada", "pendente", cell),
        (uuid.uuid4(), dt.date(2026, 12, 28), "00:00", "cancelada", "enviado", cell),
    ]
    result = access.read_today_reports(db, actor, now, 1, 1)
    assert [item.status for item in result["items"]] == [expected or "horario_indefinido"]
    assert result["total"] == (2 if expected else 1)
    assert result["sem_horario"] == 1
    assert result["atrasados"] == (expected == "atrasado")
    query = db.execute.call_args.args[0]
    sql = str(query)
    assert "celula_reuniao.igreja_id" in sql and "celulas.igreja_id" in sql
    assert "celulas.lider_id" in sql
    assert "celula_reuniao.relatorio_status =" in sql
    assert dt.date(2026, 12, 21 if now.day == 28 else 14) in query.compile().params.values()
    assert reader.call_count == 2


def test_empty_still_rechecks_role(fixture):
    actor, _, reader, db = fixture
    reader.side_effect = [(actor, None), (SimpleNamespace(roles=set()), None)]
    with pytest.raises(HTTPException) as exc:
        access.read_today_reports(db, actor, now_in_sao_paulo(), 1, 25)
    assert exc.value.status_code == 403
    db.execute.assert_not_called()


def test_lost_cell_access_rejects_page(fixture):
    actor, cell, _, db = fixture
    now = now_in_sao_paulo()
    db.execute.return_value = [
        (uuid.uuid4(), now.date(), None, "realizada", "pendente", cell),
    ]
    db.scalars.return_value = []
    with pytest.raises(HTTPException) as exc:
        access.read_today_reports(db, actor, now, 1, 25)
    assert exc.value.status_code == 403
