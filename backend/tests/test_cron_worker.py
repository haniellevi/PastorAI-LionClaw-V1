"""Tests for the cron worker: interval parsing, scheduling and dispatch (O5).

Uses in-memory fakes (no DB, no Evolution). Verifies frequency parsing, the
"is this cron due?" decision (recurring vs state-driven), that SLA-action crons
invoke the engine while unknown actions are skipped, and that CronWorker.tick
runs the global SLA sweep plus due crons and always releases the session.
"""

from __future__ import annotations

import datetime as dt
import uuid
from threading import Lock, Thread
from types import SimpleNamespace

from app.workers.cron_worker import (
    CronWorker,
    WORKER_HEARTBEAT_TTL_SECONDS,
    parse_interval,
    run_due_crons,
    _should_run,
)

_T0 = dt.datetime(2026, 6, 13, 12, 0, tzinfo=dt.timezone.utc)


def _cron(
    *,
    nome: str = "cron",
    frequencia: str | None = None,
    gatilho_estado: str | None = None,
    acao: str | None = None,
    ativo: bool = True,
):
    cron = SimpleNamespace(
        id=uuid.uuid4(),
        igreja_id=uuid.uuid4(),
        nome=nome,
        frequencia=frequencia,
        gatilho_estado=gatilho_estado,
        acao=acao,
        ativo=ativo,
    )
    return cron


class _FakeScalars:
    def __init__(self, items: list) -> None:
        self._items = items

    def all(self) -> list:
        return list(self._items)


class _FakeResult:
    def __init__(self, items: list) -> None:
        self._items = items

    def scalars(self) -> _FakeScalars:
        return _FakeScalars(self._items)


class FakeCronSession:
    """Serves active crons for the select(Cron) query; tracks rollback/close."""

    def __init__(self, crons: list) -> None:
        self._crons = crons
        self.rolled_back = False
        self.closed = False

    def execute(self, statement, params=None) -> _FakeResult:
        return _FakeResult(self._crons)

    def rollback(self) -> None:
        self.rolled_back = True

    def close(self) -> None:
        self.closed = True


class FakeEngine:
    """Counts run_for_igreja calls; returns a fixed handled list."""

    def __init__(self, handled: int = 1) -> None:
        self.calls: list[uuid.UUID] = []
        self._handled = handled

    def run_for_igreja(
        self, session, igreja_id, now=None, *, progress_callback=None
    ) -> list:
        self.calls.append(igreja_id)
        if progress_callback is not None:
            progress_callback()
        return [object()] * self._handled


class ClosingEngine(FakeEngine):
    def __init__(self) -> None:
        super().__init__()
        self.close_calls = 0

    def close(self) -> None:
        self.close_calls += 1


# ---------------------------------------------------------------------------
# parse_interval
# ---------------------------------------------------------------------------
def test_parse_named_intervals() -> None:
    assert parse_interval("hourly") == dt.timedelta(hours=1)
    assert parse_interval("DAILY") == dt.timedelta(days=1)
    assert parse_interval("continuo") == dt.timedelta(0)


def test_parse_compact_intervals() -> None:
    assert parse_interval("5m") == dt.timedelta(minutes=5)
    assert parse_interval("2h") == dt.timedelta(hours=2)
    assert parse_interval("30s") == dt.timedelta(seconds=30)
    assert parse_interval("1d") == dt.timedelta(days=1)


def test_parse_unknown_returns_none() -> None:
    assert parse_interval(None) is None
    assert parse_interval("") is None
    assert parse_interval("sometimes") is None
    assert parse_interval("xh") is None


# ---------------------------------------------------------------------------
# _should_run
# ---------------------------------------------------------------------------
def test_state_driven_runs_every_tick() -> None:
    cron = _cron(gatilho_estado="sla_vencido", frequencia=None)
    last_run: dict[str, dt.datetime] = {str(cron.id): _T0}
    assert _should_run(cron, _T0, last_run) is True


def test_recurring_runs_first_time_then_throttles() -> None:
    cron = _cron(frequencia="hourly")
    last_run: dict[str, dt.datetime] = {}
    assert _should_run(cron, _T0, last_run) is True
    last_run[str(cron.id)] = _T0
    # 30 min later: not due yet.
    assert _should_run(cron, _T0 + dt.timedelta(minutes=30), last_run) is False
    # 60 min later: due again.
    assert _should_run(cron, _T0 + dt.timedelta(hours=1), last_run) is True


def test_unparseable_recurring_never_runs() -> None:
    cron = _cron(frequencia="weirdly", gatilho_estado=None)
    assert _should_run(cron, _T0, {}) is False


# ---------------------------------------------------------------------------
# run_due_crons
# ---------------------------------------------------------------------------
def test_free_text_is_inert_and_skips_do_not_count() -> None:
    session = FakeCronSession([
        _cron(acao=description, frequencia="continuo")
        for description in ("não cobrar prazo", "rodar_sla_cobranca", "aviso interno", None)
    ])
    engine = FakeEngine()
    last_run = {}
    progress = []
    assert run_due_crons(
        session, engine=engine, now=_T0, last_run=last_run,
        progress_callback=lambda: progress.append(True),
    ) == 0
    assert engine.calls == []
    assert last_run == {}
    assert len(progress) == 5  # After discovery and once per inspected row.


def test_not_due_cron_is_not_dispatched() -> None:
    cron = _cron(acao="rodar_sla", frequencia="hourly")
    session = FakeCronSession([cron])
    engine = FakeEngine()
    last_run = {str(cron.id): _T0}
    dispatched = run_due_crons(
        session, engine=engine, now=_T0 + dt.timedelta(minutes=1), last_run=last_run
    )
    assert dispatched == 0
    assert engine.calls == []


# ---------------------------------------------------------------------------
# CronWorker.tick
# ---------------------------------------------------------------------------
def test_tick_runs_one_normal_sweep_with_tenant_rollback(monkeypatch) -> None:
    import app.services.sla_engine as sla_module
    import app.workers.cron_worker as worker_module

    cron = _cron(acao="não cobrar prazo", frequencia="continuo")
    other = uuid.uuid4()
    shared = FakeCronSession([])
    rows = iter([[cron.igreja_id], [cron.igreja_id, other], [cron]])
    shared.execute = lambda _statement: _FakeResult(next(rows))
    tenant_sessions = [FakeCronSession([]), FakeCronSession([])]
    sessions = iter([shared, *tenant_sessions])
    pinned = {}

    def pin(session, igreja_id, *, source):
        assert source == "cron_sla"
        pinned[igreja_id] = session

    class Engine(FakeEngine):
        def run_for_igreja(self, session, igreja_id, now=None, *, progress_callback=None):
            assert session is pinned[igreja_id]
            assert now == _T0
            handled = super().run_for_igreja(
                session, igreja_id, now, progress_callback=progress_callback
            )
            if igreja_id == cron.igreja_id:
                raise RuntimeError("falha simulada de SLA")
            return handled

    monkeypatch.setattr(sla_module, "mark_tenant_scoped", pin)
    monkeypatch.setattr(worker_module, "run_pending_plan_changes", lambda *_a, **_k: 0)
    engine = Engine()
    worker = CronWorker(session_factory=lambda: next(sessions), engine=engine, tick_seconds=300)
    monkeypatch.setattr(worker, "_purge_oauth_flows", lambda _now: 0)
    counters = worker.tick(now=_T0)

    assert counters["sla_handled"] == 1
    assert counters["crons_run"] == 0
    assert sorted(engine.calls) == sorted([cron.igreja_id, other])
    assert pinned[cron.igreja_id].rolled_back
    assert not pinned[other].rolled_back
    assert not shared.rolled_back
    assert shared.closed and all(session.closed for session in tenant_sessions)


def test_tick_includes_autoupgrade_plan_change_pass(monkeypatch) -> None:
    """O tick processa as operações de autoupgrade pendentes (billing)."""
    session = FakeCronSession([])
    import app.workers.cron_worker as worker_module

    monkeypatch.setattr(
        worker_module,
        "run_all_igrejas",
        lambda s, e, now, session_factory=None, progress_callback=None: 0,
    )
    seen: dict = {}

    def _fake_pass(s, session_factory=None, progress_callback=None):
        seen["session"] = s
        seen["factory"] = session_factory
        if progress_callback is not None:
            progress_callback()
        return 2

    monkeypatch.setattr(worker_module, "run_pending_plan_changes", _fake_pass)

    factory = lambda: session  # noqa: E731
    worker = CronWorker(session_factory=factory, engine=FakeEngine(), tick_seconds=300)
    counters = worker.tick(now=_T0)

    assert counters["plan_changes_completed"] == 2
    # A descoberta usa a sessão compartilhada; o processamento recebe a MESMA
    # factory do worker para abrir sessões tenant-scoped próprias (D3).
    assert seen["session"] is session
    assert seen["factory"] is factory
    assert session.closed is True


def test_tick_isolates_plan_change_failure_from_sla_and_crons(monkeypatch) -> None:
    """Fronteira própria: billing quebrado nunca derruba SLA nem crons."""
    cron = _cron(acao="rodar_sla", frequencia="continuo")
    session = FakeCronSession([cron])
    import app.workers.cron_worker as worker_module

    monkeypatch.setattr(
        worker_module,
        "run_all_igrejas",
        lambda s, e, now, session_factory=None, progress_callback=None: 3,
    )

    def _boom(s, session_factory=None, progress_callback=None):
        raise RuntimeError("billing pass exploded")

    monkeypatch.setattr(worker_module, "run_pending_plan_changes", _boom)

    worker = CronWorker(
        session_factory=lambda: session, engine=FakeEngine(), tick_seconds=300
    )
    counters = worker.tick(now=_T0)

    assert counters["sla_handled"] == 3
    assert counters["crons_run"] == 0
    assert counters["plan_changes_completed"] == 0
    assert session.closed is True


def test_run_closes_engine_created_by_worker_even_after_tick_error(
    monkeypatch,
) -> None:
    import app.workers.cron_worker as worker_module

    engine = ClosingEngine()
    monkeypatch.setattr(worker_module, "SlaEngine", lambda: engine)
    worker = CronWorker(
        session_factory=lambda: object(),
        tick_seconds=300,
        heartbeat_publisher=lambda *_args: None,
    )

    def stop_and_fail(now=None):
        worker.stop()
        raise RuntimeError("tick failed")

    monkeypatch.setattr(worker, "tick", stop_and_fail)

    worker.run()

    assert engine.close_calls == 1


def test_run_does_not_close_injected_engine(monkeypatch) -> None:
    engine = ClosingEngine()
    worker = CronWorker(
        session_factory=lambda: object(),
        engine=engine,
        tick_seconds=300,
        heartbeat_publisher=lambda *_args: None,
    )

    def stop_after_tick(now=None):
        worker.stop()
        return {
            "sla_handled": 0,
            "crons_run": 0,
            "oauth_flows_purged": 0,
            "plan_changes_completed": 0,
        }

    monkeypatch.setattr(worker, "tick", stop_after_tick)

    worker.run()

    assert engine.close_calls == 0


def test_run_publishes_worker_progress_states(monkeypatch) -> None:
    heartbeats: list[tuple[str, int]] = []
    worker = CronWorker(
        session_factory=lambda: object(),
        engine=ClosingEngine(),
        tick_seconds=300,
        heartbeat_publisher=lambda state, ttl: heartbeats.append((state, ttl)),
    )

    def stop_after_tick(now=None):
        worker.stop()
        return {
            "sla_handled": 0,
            "crons_run": 0,
            "oauth_flows_purged": 0,
            "plan_changes_completed": 0,
        }

    monkeypatch.setattr(worker, "tick", stop_after_tick)

    worker.run()

    assert heartbeats == [
        ("running", WORKER_HEARTBEAT_TTL_SECONDS),
        ("ready", WORKER_HEARTBEAT_TTL_SECONDS),
        ("stopped", WORKER_HEARTBEAT_TTL_SECONDS),
    ]


def test_long_tick_with_cooperative_progress_keeps_heartbeat_alive() -> None:
    now = [0.0]
    heartbeats: list[tuple[str, int]] = []
    worker = CronWorker(
        session_factory=lambda: object(),
        engine=ClosingEngine(),
        tick_seconds=300,
        heartbeat_publisher=lambda state, ttl: heartbeats.append((state, ttl)),
        progress_clock=lambda: now[0],
        progress_timeout_seconds=10,
    )
    worker._running = True  # noqa: SLF001

    # The total operation lasts far beyond the ten-second progress TTL, but
    # cooperative boundaries renew progress before each watchdog observation.
    for _ in range(4):
        now[0] += 4
        worker._record_progress()  # noqa: SLF001
        now[0] += 4
        worker._record_progress()  # noqa: SLF001
        assert worker._heartbeat_once() is True  # noqa: SLF001

    assert worker._running is True  # noqa: SLF001
    assert heartbeats == [
        ("ready", WORKER_HEARTBEAT_TTL_SECONDS),
    ] * 4


def test_stuck_tick_stops_heartbeat_without_blind_renewal() -> None:
    now = [0.0]
    heartbeats: list[tuple[str, int]] = []
    worker = CronWorker(
        session_factory=lambda: object(),
        engine=ClosingEngine(),
        tick_seconds=300,
        heartbeat_publisher=lambda state, ttl: heartbeats.append((state, ttl)),
        progress_clock=lambda: now[0],
        progress_timeout_seconds=10,
    )
    worker._running = True  # noqa: SLF001
    worker._record_progress()  # noqa: SLF001
    now[0] = 11

    assert worker._heartbeat_once() is False  # noqa: SLF001
    assert worker._running is False  # noqa: SLF001
    assert heartbeats == [("error", WORKER_HEARTBEAT_TTL_SECONDS)]


def test_tick_threads_progress_callback_through_all_long_phases(monkeypatch) -> None:
    import app.workers.cron_worker as worker_module

    session = FakeCronSession([])
    callbacks: list[object] = []

    def sla(_session, _engine, _now, *, session_factory, progress_callback):
        callbacks.append(progress_callback)
        progress_callback()
        return 0

    def billing(_session, *, session_factory, progress_callback):
        callbacks.append(progress_callback)
        progress_callback()
        return 0

    monkeypatch.setattr(worker_module, "run_all_igrejas", sla)
    monkeypatch.setattr(worker_module, "run_pending_plan_changes", billing)
    worker = CronWorker(
        session_factory=lambda: session,
        engine=FakeEngine(),
        tick_seconds=300,
    )

    worker.tick(now=_T0)

    assert callbacks == [worker._record_progress, worker._record_progress]  # noqa: SLF001


class _LockWithHandoff:
    """Real lock that lets another thread act right after the first release."""

    def __init__(self, handoff) -> None:
        self._lock = Lock()
        self._handoff = handoff

    def __enter__(self):
        self._lock.acquire()

    def __exit__(self, *_exc) -> None:
        self._lock.release()
        handoff, self._handoff = self._handoff, None
        if handoff is not None:
            handoff()


def _watched_worker(now: list[float], heartbeats: list[str]) -> CronWorker:
    worker = CronWorker(
        session_factory=lambda: object(),
        engine=ClosingEngine(),
        tick_seconds=300,
        heartbeat_publisher=lambda state, _ttl: heartbeats.append(state),
        progress_clock=lambda: now[0],
    )
    worker._running = True  # noqa: SLF001
    return worker


def test_progress_recorded_in_time_is_not_judged_by_a_later_clock() -> None:
    """Item 241: the watchdog loses the CPU right after reading the last mark."""
    now, heartbeats = [0.0], []
    worker = _watched_worker(now, heartbeats)

    def main_loop_runs() -> None:
        now[0] = 30.0  # still inside the 30 s window
        thread = Thread(target=worker._record_progress)  # noqa: SLF001
        thread.start()
        thread.join(5)
        assert not thread.is_alive()
        now[0] = 30.1  # the watchdog only gets the CPU back here

    now[0] = 29.9
    worker._progress_lock = _LockWithHandoff(main_loop_runs)  # noqa: SLF001

    assert worker._heartbeat_once() is True  # noqa: SLF001
    assert worker._running is True  # noqa: SLF001
    assert heartbeats == ["ready"]
    assert now[0] == 30.1  # the handoff really ran inside the check


def test_real_stall_is_still_detected_at_the_same_instant() -> None:
    now, heartbeats = [0.0], []
    worker = _watched_worker(now, heartbeats)
    now[0] = 30.0
    assert worker._heartbeat_once() is True  # noqa: SLF001

    now[0] = 30.1
    # Progress that arrives after the verdict is late: it must not undo the stop.
    worker._progress_lock = _LockWithHandoff(worker._record_progress)  # noqa: SLF001
    assert worker._heartbeat_once() is False  # noqa: SLF001
    assert worker._running is False  # noqa: SLF001
    assert heartbeats == ["ready", "error"]
