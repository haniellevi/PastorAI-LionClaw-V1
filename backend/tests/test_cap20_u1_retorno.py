"""U1 offline: exclusão da igreja, reset, rollback do caller e retorno de código.

Sessão e provedores simulados; nenhum SQL é executado. O "código anterior"
é o serviço sem a limpeza editorial (único delta de ciclo de vida do U1); a
recusa do banco é simulada com um erro 23503. Cascata, FKs e dados realmente
preservados só são provados em ``test_cap20_u1_pg17.py``.
"""
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy.exc import IntegrityError

from app.routers import platform_admin
from app.services import tenant_deletion as lifecycle

TABLES = ("conhecimento_operacoes", "conhecimento_documentos", "conhecimento_versoes")
PARTIAL = [set(c) for c in (
    TABLES[:1], TABLES[1:2], TABLES[2:], TABLES[:2], TABLES[1:], (TABLES[0], TABLES[2]))]


class Banco:
    """Sessão falsa do ciclo de vida, com uma ou duas igrejas fictícias."""

    def __init__(self, *, churches=1, fail_on=None, error=None):
        self.churches = [SimpleNamespace(id=uuid4(), nome=f"Igreja fictícia {n}")
                         for n in range(churches)]
        self.account = uuid4()  # conta de plataforma preservada
        self.statements, self.fail_on, self.error = [], fail_on, error
        self.session = Mock()
        self.session.execute.side_effect = self.execute
        self._selected = iter(self.churches)
        self.tenant = None

    def execute(self, statement, params=None):
        sql = str(statement)
        if sql.startswith("SELECT igrejas.") and "FOR UPDATE" in sql:
            self.tenant = next(self._selected)
        self.statements.append((sql, params))
        if self.fail_on and self.fail_on(sql, self.tenant):
            raise self.error
        result = Mock()
        result.all.return_value = []
        result.scalars.return_value.all.return_value = []
        result.scalar_one_or_none.return_value = None
        result.scalar_one.return_value = True  # principal administrativo
        if "ORDER BY igrejas.id" in sql:
            result.scalars.return_value.all.return_value = [c.id for c in self.churches]
        elif sql.startswith("SELECT igrejas."):
            result.scalar_one_or_none.return_value = self.tenant
        elif sql.startswith("SELECT app_users.id"):
            result.all.return_value = [(self.account, "fictitious-clerk")]
        elif sql.startswith("SELECT platform_admins."):
            result.scalars.return_value.all.return_value = [self.account]
        return result

    def editorial_deletes(self):
        return [(s.split()[2], p["igreja_id"]) for s, p in self.statements
                if s.startswith("delete from public.conhecimento_")]

    def detached(self):
        return any(s.startswith("UPDATE app_users SET igreja_id") for s, _ in self.statements)


@pytest.fixture(autouse=True)
def lifecycle_doubles(monkeypatch):
    monkeypatch.setattr(lifecycle, "_assert_e4b_empty", lambda db, t: None)
    monkeypatch.setattr(lifecycle, "_assert_reset_e4b_empty", lambda db, lock_tables=False: None)
    monkeypatch.setattr(lifecycle, "_table_exists", lambda db, table: True)
    monkeypatch.setattr(lifecycle, "_build_cleanup_tasks", lambda *args: ())
    monkeypatch.setattr(lifecycle, "_audit", lambda *args: None)
    monkeypatch.setattr(lifecycle, "load_cleanup_drain_state",
                        lambda db: SimpleNamespace(pending_tasks=()))


def old_code(monkeypatch):
    monkeypatch.setattr(lifecycle, "_delete_editorial_dependencies", lambda db, t: None)


def fk_violation():
    original = type("ForeignKeyViolation", (Exception,), {"pgcode": "23503"})()
    return IntegrityError("fictitious", {}, original)


def actor(banco):
    return lifecycle.TenantDeletionActor(banco.account, None)


def delete_route(banco, monkeypatch):
    drain = Mock()
    monkeypatch.setattr(platform_admin, "run_pending_cleanup", drain)
    providers = [Mock() for _ in range(4)]
    admin = SimpleNamespace(app_user_id=str(banco.account), email="admin@example.invalid")
    with pytest.raises(HTTPException) as error:
        platform_admin.delete_igreja(str(banco.churches[0].id), banco.session, admin, *providers)
    drain.assert_not_called()
    assert all(not provider.method_calls for provider in providers)
    banco.session.commit.assert_not_called()
    banco.session.rollback.assert_called_once_with()
    banco.session.delete.assert_not_called()
    return error.value


@pytest.mark.parametrize("present", PARTIAL, ids=lambda p: "+".join(sorted(t[13:] for t in p)))
def test_any_partial_foundation_blocks_before_writing(monkeypatch, present):
    monkeypatch.setattr(lifecycle, "_table_exists", lambda db, table: table in present)
    session = Mock()
    with pytest.raises(lifecycle.TenantDeletionBlocked):
        lifecycle._delete_editorial_dependencies(session, uuid4())
    session.execute.assert_not_called()


def test_failure_on_second_delete_reaches_the_caller_uncommitted():
    session = Mock()
    session.execute.side_effect = [Mock(), RuntimeError("fictitious second write")]
    with pytest.raises(RuntimeError):
        lifecycle._delete_editorial_dependencies(session, uuid4())
    assert session.execute.call_count == 2
    session.commit.assert_not_called()


@pytest.mark.parametrize("table", ["conhecimento_operacoes", "conhecimento_documentos"])
def test_editorial_failure_stops_before_detaching_the_account(table):
    banco = Banco(fail_on=lambda sql, t: sql.startswith(f"delete from public.{table}"),
                  error=fk_violation())
    with pytest.raises(IntegrityError):
        lifecycle.delete_tenant_locally(banco.session, banco.churches[0].id, actor(banco))
    assert not banco.detached()
    banco.session.delete.assert_not_called()
    banco.session.commit.assert_not_called()


def test_route_answers_409_and_rolls_back_on_partial_foundation(monkeypatch):
    monkeypatch.setattr(lifecycle, "_table_exists",
                        lambda db, table: table == "conhecimento_documentos")
    banco = Banco()
    error = delete_route(banco, monkeypatch)
    assert error.status_code == 409 and "editorial" in error.detail
    assert not banco.editorial_deletes() and not banco.detached()


def test_route_rolls_back_when_the_editorial_delete_fails(monkeypatch):
    banco = Banco(fail_on=lambda sql, t: sql.startswith("delete from public.conhecimento_doc"),
                  error=fk_violation())
    error = delete_route(banco, monkeypatch)
    assert error.status_code == 500 and "fictitious" not in error.detail
    assert not banco.detached()


def test_previous_code_is_blocked_by_reference_and_erases_nothing(monkeypatch):
    old_code(monkeypatch)
    banco = Banco(fail_on=lambda sql, t: sql.startswith("UPDATE app_users SET igreja_id"),
                  error=fk_violation())
    error = delete_route(banco, monkeypatch)
    # Bloqueio legítimo, porém sem diagnóstico: o código anterior responde 500.
    assert error.status_code == 500
    assert banco.editorial_deletes() == []
    # Deletes de outras tabelas já emitidos antes da recusa são desfeitos pelo
    # rollback do caller (conferido em delete_route).
    assert not any("conhecimento" in s for s, _ in banco.statements)


def test_reset_cleans_each_church_with_its_own_id_only():
    banco = Banco(churches=2)
    result = lifecycle.reset_all_tenants(banco.session, actor(banco))
    assert result.igrejas_deleted == 2
    a, b = (c.id for c in banco.churches)
    assert banco.editorial_deletes() == [
        ("public.conhecimento_operacoes", a), ("public.conhecimento_documentos", a),
        ("public.conhecimento_operacoes", b), ("public.conhecimento_documentos", b),
    ]
    banco.session.commit.assert_not_called()


@pytest.mark.parametrize("previous_code", [False, True])
def test_reset_failure_in_second_church_leaves_commit_to_nobody(monkeypatch, previous_code):
    if previous_code:
        old_code(monkeypatch)
        marker = "UPDATE app_users SET igreja_id"
    else:
        marker = "delete from public.conhecimento_documentos"
    banco = Banco(churches=2, error=fk_violation())
    banco.fail_on = lambda sql, t: sql.startswith(marker) and t is banco.churches[1]
    with pytest.raises(IntegrityError):
        lifecycle.reset_all_tenants(banco.session, actor(banco))
    banco.session.commit.assert_not_called()
    assert banco.session.delete.call_count == 1  # só dentro da transação do caller


def test_reset_with_partial_foundation_is_blocked(monkeypatch):
    monkeypatch.setattr(lifecycle, "_table_exists",
                        lambda db, table: table == "conhecimento_versoes")
    banco = Banco(churches=2)
    with pytest.raises(lifecycle.TenantDeletionBlocked):
        lifecycle.reset_all_tenants(banco.session, actor(banco))
    banco.session.delete.assert_not_called()
    banco.session.commit.assert_not_called()


def test_returning_to_current_code_completes_the_blocked_deletion(monkeypatch):
    blocked = Banco(fail_on=lambda sql, t: sql.startswith("UPDATE app_users SET igreja_id"),
                    error=fk_violation())
    with monkeypatch.context() as previous:
        old_code(previous)
        with pytest.raises(IntegrityError):
            lifecycle.delete_tenant_locally(
                blocked.session, blocked.churches[0].id, actor(blocked))
    restored = Banco()
    result = lifecycle.delete_tenant_locally(
        restored.session, restored.churches[0].id, actor(restored))
    assert result.deleted_now and restored.detached()
    assert len(restored.editorial_deletes()) == 2
    restored.session.delete.assert_called_once_with(restored.churches[0])
