"""PostgreSQL check that overlapping broadcast workers send each delivery at most once.

The production contract keeps exactly one broadcast worker running, including
across daemon restarts and rollbacks.  These tests do not replace that
contract: they check, with synthetic data on a disposable database, the
application-level fallback if two processes ever overlap (an old standalone
worker plus its replacement, or a worker restarted mid-send).  The service's
claim SQL (``FOR UPDATE SKIP LOCKED``), transport fence and reaper run
unchanged; only Evolution is simulated.  The tables and tenant policies here
are a minimal synthetic projection, not the production schema or its RLS.
"""

from __future__ import annotations

import datetime as dt
import threading
import time
import uuid
from collections import Counter

import pytest
from sqlalchemy import create_engine, func, select, text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

from app.db.models import (
    Base,
    Broadcast,
    BroadcastEntrega,
    BroadcastExecucao,
    Igreja,
    Pessoa,
    WhatsappConnection,
)
from app.services import broadcast_delivery as delivery
from app.services.evolution import BroadcastSendResult
from tests.conftest_rls import rls_database_url  # noqa: F401

pytestmark = pytest.mark.rls_integration

UTC = dt.timezone.utc
_SCHEMA = "broadcast_overlap_pg17"
_TENANT_TABLES = (
    "pessoas",
    "whatsapp_connections",
    "broadcasts",
    "broadcast_execucoes",
    "broadcast_entregas",
)
_NOW = dt.datetime(2026, 8, 5, 12, 0, tzinfo=UTC)


def _tables():
    names: set[str] = set()

    def collect(table) -> None:
        if table.name in names:
            return
        names.add(table.name)
        for fk in table.foreign_keys:
            collect(fk.column.table)

    for model in (Pessoa, WhatsappConnection, Broadcast, BroadcastExecucao, BroadcastEntrega):
        collect(model.__table__)
    return [Base.metadata.tables[name] for name in sorted(names)]


@pytest.fixture
def overlap_engine(rls_database_url) -> Engine:  # noqa: F811
    admin = create_engine(rls_database_url, future=True)
    with admin.begin() as conn:
        conn.execute(text(f"drop schema if exists {_SCHEMA} cascade"))
        conn.execute(text(f"create schema {_SCHEMA}"))
        conn.execute(text("""
            do $$ begin
              if not exists (select 1 from pg_roles where rolname = 'authenticated') then
                create role authenticated nologin noinherit nobypassrls;
              end if;
            end $$;
        """))
    engine = create_engine(
        rls_database_url,
        future=True,
        pool_size=8,
        connect_args={"options": f"-csearch_path={_SCHEMA}"},
    )
    with engine.begin() as conn:
        Base.metadata.create_all(conn, tables=_tables())
        conn.execute(text(f"grant usage on schema {_SCHEMA} to authenticated"))
        conn.execute(text(
            f"grant select, insert, update, delete on all tables in schema {_SCHEMA} "
            "to authenticated"
        ))
        for table in _TENANT_TABLES:
            conn.execute(text(f"alter table {table} enable row level security"))
            conn.execute(text(
                f"create policy tenant_only on {table} to authenticated "
                "using (igreja_id = nullif(current_setting('app.tenant_igreja_id', true), '')::uuid) "
                "with check (igreja_id = nullif(current_setting('app.tenant_igreja_id', true), '')::uuid)"
            ))
    try:
        yield engine
    finally:
        engine.dispose()
        with admin.begin() as conn:
            conn.execute(text(f"drop schema if exists {_SCHEMA} cascade"))
        admin.dispose()


def _seed(engine: Engine, recipients: int) -> tuple[uuid.UUID, list[uuid.UUID]]:
    igreja_id = uuid.uuid4()
    broadcast_id = uuid.uuid4()
    execution_id = uuid.uuid4()
    delivery_ids: list[uuid.UUID] = []
    with Session(engine) as session, session.begin():
        session.add(Igreja(id=igreja_id, nome="Igreja Ficticia"))
        session.flush()
        session.add(WhatsappConnection(
            igreja_id=igreja_id, instance="instancia-ficticia", status="online"
        ))
        session.add(Broadcast(
            id=broadcast_id,
            igreja_id=igreja_id,
            titulo="Aviso ficticio",
            mensagem="mensagem ficticia",
            segmentos=["membros"],
            modo="agora",
        ))
        session.flush()
        session.add(BroadcastExecucao(
            id=execution_id,
            igreja_id=igreja_id,
            broadcast_id=broadcast_id,
            seq=1,
            data_nominal=_NOW.date(),
        ))
        session.flush()
        for index in range(recipients):
            person_id = uuid.uuid4()
            phone = f"119990{index:05d}"
            session.add(Pessoa(
                id=person_id,
                igreja_id=igreja_id,
                nome=f"Pessoa ficticia {index}",
                telefone=phone,
                consentimento=True,
                optout=False,
            ))
            session.flush()
            delivery_id = uuid.uuid4()
            delivery_ids.append(delivery_id)
            session.add(BroadcastEntrega(
                id=delivery_id,
                igreja_id=igreja_id,
                execucao_id=execution_id,
                pessoa_id=person_id,
                telefone=phone,
                status="pendente",
                criado_em=_NOW - dt.timedelta(minutes=1),
            ))
    return igreja_id, delivery_ids


class _RecordingEvolution:
    def __init__(self) -> None:
        self.calls: list[str] = []
        self.calls_by_worker: Counter = Counter()
        self._lock = threading.Lock()

    def send_text_classificado(self, _instance, phone, _message, *, igreja_id):
        with self._lock:
            self.calls.append(phone)
            self.calls_by_worker[threading.current_thread().name] += 1
        return BroadcastSendResult("aceito")


class _RendezvousEvolution(_RecordingEvolution):
    """Hold each worker's first transport until both workers are inside it.

    Each worker can only reach the transport after committing its own claim,
    so the rendezvous proves both processes held distinct claims at the same
    time.  The bounded timeout breaks the barrier instead of hanging.
    """

    def __init__(self, workers: int, timeout: float) -> None:
        super().__init__()
        self._rendezvous = threading.Barrier(workers, timeout=timeout)
        self._entered: set[str] = set()
        self._entered_lock = threading.Lock()
        self.rendezvous_failed = False

    def send_text_classificado(self, instance, phone, message, *, igreja_id):
        worker = threading.current_thread().name
        with self._entered_lock:
            first = worker not in self._entered
            self._entered.add(worker)
        if first:
            try:
                self._rendezvous.wait()
            except threading.BrokenBarrierError:
                self.rendezvous_failed = True
                raise
        return super().send_text_classificado(
            instance, phone, message, igreja_id=igreja_id
        )


def _statuses(engine: Engine) -> Counter:
    with Session(engine) as session:
        return Counter(session.execute(select(BroadcastEntrega.status)).scalars().all())


def test_old_and_replacement_workers_overlapping_send_each_delivery_once(overlap_engine):
    _seed(overlap_engine, recipients=12)
    factory = sessionmaker(bind=overlap_engine)
    workers = ("broadcast-antigo-avulso", "broadcast-substituto")
    evolution = _RendezvousEvolution(workers=len(workers), timeout=10)
    errors: list[BaseException] = []

    def pending() -> int:
        with Session(overlap_engine) as session:
            return session.execute(
                select(func.count()).select_from(BroadcastEntrega).where(
                    BroadcastEntrega.status.in_(("pendente", "falhou_retentavel"))
                )
            ).scalar_one()

    def run(worker_id: str) -> None:
        # Like the real worker loop, a cycle that found the execution row busy
        # (SKIP LOCKED) simply runs again on the next tick, within a deadline.
        deadline = time.monotonic() + 15
        try:
            while time.monotonic() < deadline:
                delivery.dispatch_pending_deliveries(
                    factory,
                    evolution,
                    now=_NOW,
                    worker_id=worker_id,
                    limit=50,
                    send_interval_ms=0,
                )
                if not pending():
                    return
                time.sleep(0.005)
        except BaseException as exc:  # pragma: no cover - surfaced below
            errors.append(exc)

    threads = [
        threading.Thread(target=run, args=(name,), name=name)
        for name in workers
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert not errors
    assert all(not thread.is_alive() for thread in threads)
    assert not evolution.rendezvous_failed
    # Both processes sent, so the overlap really happened.
    assert set(evolution.calls_by_worker) == set(workers)
    assert all(evolution.calls_by_worker[name] >= 1 for name in workers)
    assert sum(evolution.calls_by_worker.values()) == 12
    # At most one transport per delivery across both processes.
    assert len(evolution.calls) == 12
    assert max(Counter(evolution.calls).values()) == 1
    assert _statuses(overlap_engine) == Counter({"aceito": 12})


def test_restart_mid_send_never_resends_and_rejects_late_result(overlap_engine):
    igreja_id, _ = _seed(overlap_engine, recipients=1)
    factory = sessionmaker(bind=overlap_engine)

    # The first process claims and then dies before recording any result.
    decision = delivery._claim_next_delivery(
        factory,
        igreja_id,
        now=_NOW,
        worker_id="processo-antes-do-reboot",
        lease_seconds=120,
        max_attempts=delivery.DEFAULT_MAX_ATTEMPTS,
    )
    assert decision.claim is not None

    # The restarted process sees a live lease and must not send.
    evolution = _RecordingEvolution()
    delivery.dispatch_pending_deliveries(
        factory,
        evolution,
        now=_NOW + dt.timedelta(seconds=30),
        worker_id="processo-apos-reboot",
        limit=5,
        send_interval_ms=0,
    )
    assert evolution.calls == []
    assert _statuses(overlap_engine) == Counter({"em_envio": 1})

    # After the lease expires the reaper quarantines it as unknown.
    after_lease = _NOW + dt.timedelta(seconds=121)
    assert delivery.reap_orphaned_deliveries(factory, now=after_lease) == 1
    assert _statuses(overlap_engine) == Counter({"desconhecido": 1})

    # A late fence or result from the dead process cannot revive the delivery.
    assert not delivery._renew_delivery_transport_fence(
        factory,
        decision.claim,
        now=after_lease,
        worker_id="processo-antes-do-reboot",
        lease_seconds=120,
    )
    assert not delivery._record_delivery_result(
        factory,
        decision.claim,
        BroadcastSendResult("aceito"),
        now=after_lease,
        worker_id="processo-antes-do-reboot",
        max_attempts=delivery.DEFAULT_MAX_ATTEMPTS,
    )

    # Neither a rolled-back nor a new process resends an unknown delivery.
    delivery.dispatch_pending_deliveries(
        factory,
        evolution,
        now=after_lease + dt.timedelta(hours=1),
        worker_id="processo-do-rollback",
        limit=5,
        send_interval_ms=0,
    )
    assert evolution.calls == []
    assert _statuses(overlap_engine) == Counter({"desconhecido": 1})


def test_stale_worker_cannot_renew_fence_after_lease_reaped(overlap_engine):
    igreja_id, _ = _seed(overlap_engine, recipients=1)
    factory = sessionmaker(bind=overlap_engine)
    stale = delivery._claim_next_delivery(
        factory,
        igreja_id,
        now=_NOW,
        worker_id="worker-congelado",
        lease_seconds=60,
        max_attempts=delivery.DEFAULT_MAX_ATTEMPTS,
    )
    assert stale.claim is not None

    with Session(overlap_engine) as session:
        assert session.execute(
            select(func.count()).select_from(BroadcastEntrega)
            .where(BroadcastEntrega.claim_por == "worker-congelado")
        ).scalar_one() == 1

    # The frozen worker wakes after its lease and after the reaper ran.
    late = _NOW + dt.timedelta(seconds=61)
    assert delivery.reap_orphaned_deliveries(factory, now=late) == 1
    assert not delivery._renew_delivery_transport_fence(
        factory,
        stale.claim,
        now=late,
        worker_id="worker-congelado",
        lease_seconds=60,
    )
    assert _statuses(overlap_engine) == Counter({"desconhecido": 1})
