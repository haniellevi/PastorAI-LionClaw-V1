"""Positive and unknown recorded consent cases in a disposable PG projection."""

from datetime import datetime, timezone, timedelta
from types import SimpleNamespace
from uuid import UUID

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db.models import Pessoa
from app.routers.conversations import (
    _latest_manual_consent_version,
    _manual_delivery_blocked,
    _respect_manual_contact_preference,
)
from tests.conftest_rls import rls_database_url  # noqa: F401

pytestmark = pytest.mark.rls_integration


def test_recorded_consent_projection_and_manual_decision_agree(rls_database_url):
    engine = create_engine(rls_database_url)
    tenant = UUID(int=1)
    version = get_settings().agent_term_version
    earlier = datetime(2026, 1, 1, tzinfo=timezone.utc)
    latest = earlier + timedelta(days=1)
    cases = [
        (False, True, [("previous", earlier), (version, latest)], False),
        (False, True, [], True),
        (False, False, [(version, latest)], True),
        (True, True, [(version, earlier), (f"optout:{version}", latest)], True),
        (False, True, [(version, earlier), ("previous", latest)], True),
        (False, True, [(version, latest), ("previous", latest)], True),
        (False, True, [(version, None)], True),
        (False, True, [(f"reoptin:{version}", latest)], True),
    ]
    try:
        with engine.connect() as conn, conn.begin():
            conn.execute(text("""
                CREATE TEMP TABLE pessoas (
                    id uuid PRIMARY KEY, igreja_id uuid NOT NULL,
                    optout boolean NOT NULL, consentimento boolean NOT NULL
                ) ON COMMIT DROP
            """))
            conn.execute(text("""
                CREATE TEMP TABLE consent_records (
                    id uuid PRIMARY KEY, igreja_id uuid NOT NULL, pessoa_id uuid NOT NULL,
                    termo_versao text, aceite_em timestamptz
                ) ON COMMIT DROP
            """))
            for i, (optout, consentimento, records, _) in enumerate(cases, start=10):
                conn.execute(text("INSERT INTO pessoas VALUES (:id,:tenant,:optout,:consentimento)"),
                             dict(id=UUID(int=i), tenant=tenant, optout=optout, consentimento=consentimento))
                for j, (term, date) in enumerate(records):
                    conn.execute(text("INSERT INTO consent_records VALUES (:id,:tenant,:person,:term,:date)"),
                                 dict(id=UUID(int=i * 10 + j), tenant=tenant, person=UUID(int=i), term=term, date=date))
            snapshot = text("SELECT * FROM consent_records ORDER BY id")
            people_snapshot = text("SELECT * FROM pessoas ORDER BY id")
            before = conn.execute(snapshot).all()
            people_before = conn.execute(people_snapshot).all()
            with Session(bind=conn) as db:
                rows = db.execute(
                    select(Pessoa.id, Pessoa.optout, Pessoa.consentimento, _latest_manual_consent_version())
                    .order_by(Pessoa.id)
                ).all()
                assert len(rows) == len(cases)
                for (person, optout, consentimento, accepted), (_, _, _, blocked) in zip(rows, cases, strict=True):
                    assert _manual_delivery_blocked(person, optout, consentimento, accepted, version) is blocked
                    conversation = SimpleNamespace(igreja_id=tenant, pessoa_id=person)
                    if blocked:
                        with pytest.raises(HTTPException) as exc:
                            _respect_manual_contact_preference(db, conversation)
                        assert exc.value.status_code == 409
                    else:
                        _respect_manual_contact_preference(db, conversation)
                assert conn.execute(snapshot).all() == before
                assert conn.execute(people_snapshot).all() == people_before
    finally:
        engine.dispose()
