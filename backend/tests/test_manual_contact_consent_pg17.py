"""Positive and unknown recorded consent cases in a disposable PG projection."""

from datetime import datetime, timezone, timedelta
from hashlib import sha256
from types import SimpleNamespace
from uuid import UUID

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, event, select, text
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db.models import Pessoa
from app.deps import CurrentUser
from app.routers._common import PaginationParams
from app.routers.conversations import (
    _latest_manual_consent_version,
    _manual_delivery_blocked,
    _respect_manual_contact_preference,
    list_conversations,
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


@pytest.mark.parametrize("role", ["admin", "operador"])
def test_complete_conversation_list_projects_recorded_consent_pg17(rls_database_url, role):
    """All rows are ordinary conversations assigned to the fictitious attendee."""
    engine = create_engine(rls_database_url)
    tenant, actor_id = UUID(int=1), UUID(int=2)
    actor = CurrentUser(
        app_user_id=str(actor_id), clerk_user_id="fixture",
        igreja_id=str(tenant), email="operator@example.invalid",
        nome="Atendente", roles=frozenset({role}),
    )
    version = get_settings().agent_term_version
    base = datetime(2026, 1, 10, tzinfo=timezone.utc)
    old, reactivated, accepted = (base - timedelta(days=i) for i in (3, 2, 1))
    cases = [
        # label, linked, optout, explicit history, sem_interesse, blocked
        ("confirmado", True, False, [(version, accepted)], False, False),
        ("desconhecido", True, False, [], True, True),
        ("retirado", True, True, [(version, old), (f"optout:{version}", accepted)], False, True),
        ("reativado", True, False, [(f"optout:{version}", old),
                                  (f"reoptin:{version}", reactivated)], False, True),
        ("reativado e confirmado", True, False, [(f"optout:{version}", old),
                                                (f"reoptin:{version}", reactivated),
                                                (version, accepted)], False, False),
        ("sem cadastro", False, False, [], False, True),
    ]
    try:
        with engine.connect() as conn, conn.begin():
            conn.execute(text("SET LOCAL TIME ZONE 'UTC'"))
            conn.execute(text("""
                CREATE TEMP TABLE pessoas (
                    id uuid PRIMARY KEY, igreja_id uuid NOT NULL, nome text,
                    tipo text, sem_interesse boolean NOT NULL, optout boolean NOT NULL,
                    consentimento boolean NOT NULL
                ) ON COMMIT DROP
            """))
            conn.execute(text("""
                CREATE TEMP TABLE consent_records (
                    id uuid PRIMARY KEY, igreja_id uuid NOT NULL, pessoa_id uuid NOT NULL,
                    termo_versao text, aceite_em timestamptz
                ) ON COMMIT DROP
            """))
            conn.execute(text("""
                CREATE TEMP TABLE app_users (
                    id uuid PRIMARY KEY, nome text, chat_nome text
                ) ON COMMIT DROP
            """))
            conn.execute(text("""
                CREATE TEMP TABLE conversations (
                    id uuid PRIMARY KEY, igreja_id uuid NOT NULL, pessoa_id uuid,
                    telefone text NOT NULL, estado text, assumido_por uuid,
                    assumido_em timestamptz, ultima_mensagem text, nao_lidas integer,
                    espera_desde timestamptz, numero_oficial boolean, updated_at timestamptz
                ) ON COMMIT DROP
            """))
            conn.execute(text("INSERT INTO app_users VALUES (:id, 'Atendente', 'Atendente curto')"),
                         {"id": actor_id})
            expected = {}
            for i, (label, linked, optout, history, sem_interesse, blocked) in enumerate(cases):
                person_id = UUID(int=10 + i) if linked else None
                conversation_id = UUID(int=30 + i)
                if linked:
                    conn.execute(text("""
                        INSERT INTO pessoas VALUES (:id,:tenant,:nome,'membro',:sem_interesse,:optout,true)
                    """), dict(id=person_id, tenant=tenant, nome=label,
                               sem_interesse=sem_interesse, optout=optout))
                    for j, (term, date) in enumerate(history):
                        conn.execute(text("""
                            INSERT INTO consent_records VALUES (:id,:tenant,:person,:term,:date)
                        """), dict(id=UUID(int=100 + i * 10 + j), tenant=tenant,
                                   person=person_id, term=term, date=date))
                updated = base - timedelta(minutes=i)
                waiting = old if i == 4 else None
                conn.execute(text("""
                    INSERT INTO conversations VALUES
                    (:id,:tenant,:person,:phone,'humano',:actor,:assumed,:message,:unread,:waiting,true,:updated)
                """), dict(id=conversation_id, tenant=tenant, person=person_id,
                           phone="00000000000", actor=actor_id, assumed=old,
                           message=f"Mensagem fictícia {i}", unread=i, waiting=waiting,
                           updated=updated))
                expected[i] = {
                    "id": str(conversation_id), "telefone": "00000000000",
                    "pessoaId": str(person_id) if linked else None,
                    "nome": label if linked else None, "estado": "humano",
                    "ultimaMensagem": f"Mensagem fictícia {i}", "naoLidas": i,
                    "assumidoPor": str(actor_id), "assumidoPorNome": "Atendente curto",
                    "assumidoEm": old.isoformat(),
                    "esperaDesde": waiting.isoformat() if waiting else None,
                    "atualizadoEm": updated.isoformat(), "tipo": "membro" if linked else None,
                    "semInteresse": sem_interesse, "envioBloqueado": blocked,
                }
            tables = ("pessoas", "consent_records", "app_users", "conversations")

            def snapshot():
                return [conn.execute(text(f"SELECT * FROM {table} ORDER BY id")).all() for table in tables]

            before = snapshot()
            queries = []

            def before_execute(*_args):
                queries.append(1)

            event.listen(conn, "before_cursor_execute", before_execute)
            try:
                with Session(bind=conn) as db:
                    page = list_conversations(
                        PaginationParams(page=1, page_size=20), db=db, current_user=actor,
                    ).model_dump()
                    # Waiting first, then recent activity; sem_interesse last.
                    ordered = [expected[i] for i in (4, 0, 2, 3, 5, 1)]
                    assert page == {"items": ordered, "page": 1, "pageSize": 20, "total": 6}
                    assert len(queries) == 2
                    page_two = list_conversations(
                        PaginationParams(page=2, page_size=2), db=db, current_user=actor,
                    ).model_dump()
                    assert page_two == {"items": ordered[2:4], "page": 2, "pageSize": 2, "total": 6}
                    assert len(queries) == 4
            finally:
                event.remove(conn, "before_cursor_execute", before_execute)
            assert snapshot() == before
            print("conversation list fixture SHA256", sha256(repr(before).encode()).hexdigest())
    finally:
        engine.dispose()
