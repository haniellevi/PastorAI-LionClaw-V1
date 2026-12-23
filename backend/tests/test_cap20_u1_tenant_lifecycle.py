"""Offline contract for U1 dependencies of the existing whole-tenant lifecycle."""
from unittest.mock import Mock
from uuid import uuid4

import pytest

from app.services import tenant_deletion as lifecycle


@pytest.mark.parametrize("present", [set(), {"conhecimento_documentos"}, {
    "conhecimento_documentos", "conhecimento_versoes", "conhecimento_operacoes",
}])
def test_editorial_cleanup_is_scoped_and_ordered(monkeypatch, present):
    session = Mock()
    tenant = uuid4()
    monkeypatch.setattr(lifecycle, "_table_exists", lambda db, table: table in present)
    if len(present) == 1:
        with pytest.raises(lifecycle.TenantDeletionBlocked):
            lifecycle._delete_editorial_dependencies(session, tenant)
        session.execute.assert_not_called()
    else:
        lifecycle._delete_editorial_dependencies(session, tenant)
        calls = [(str(c.args[0]), c.args[1]) for c in session.execute.call_args_list]
        assert calls == ([
            ("delete from public.conhecimento_operacoes where igreja_id = :igreja_id", {"igreja_id": tenant}),
            ("delete from public.conhecimento_documentos where igreja_id = :igreja_id", {"igreja_id": tenant}),
        ] if present else [])


def test_editorial_cleanup_failure_does_not_continue(monkeypatch):
    session = Mock()
    session.execute.side_effect = RuntimeError("fictitious write failure")
    monkeypatch.setattr(lifecycle, "_table_exists", lambda db, table: True)
    with pytest.raises(RuntimeError):
        lifecycle._delete_editorial_dependencies(session, uuid4())
    assert session.execute.call_count == 1
    session.commit.assert_not_called()


def test_whole_tenant_removal_cleans_editorial_before_preserved_account_detach(monkeypatch):
    from types import SimpleNamespace

    tenant, account = uuid4(), uuid4()
    church = SimpleNamespace(id=tenant, nome="Igreja fictícia")
    session = Mock()
    statements = []

    def execute(statement, params=None):
        sql = str(statement)
        statements.append((sql, params))
        result = Mock()
        result.all.return_value = []
        result.scalars.return_value.all.return_value = []
        result.scalar_one_or_none.return_value = None
        if sql.startswith("SELECT igrejas."):
            result.scalar_one_or_none.return_value = church
        elif sql.startswith("SELECT app_users.id"):
            result.all.return_value = [(account, "fictitious-clerk")]
        elif sql.startswith("SELECT platform_admins."):
            result.scalars.return_value.all.return_value = [account]
        return result

    session.execute.side_effect = execute
    monkeypatch.setattr(lifecycle, "_assert_e4b_empty", lambda db, t: None)
    monkeypatch.setattr(lifecycle, "_table_exists", lambda db, table: True)
    monkeypatch.setattr(lifecycle, "_build_cleanup_tasks", lambda *args: ())
    monkeypatch.setattr(lifecycle, "_audit", lambda *args: None)
    actor = lifecycle.TenantDeletionActor(account, None)

    result = lifecycle.delete_tenant_locally(session, tenant, actor)
    assert result.deleted_now and result.igreja_id == tenant
    ops = next(i for i, (sql, _) in enumerate(statements) if sql.startswith("delete from public.conhecimento_operacoes"))
    docs = next(i for i, (sql, _) in enumerate(statements) if sql.startswith("delete from public.conhecimento_documentos"))
    detach = next(i for i, (sql, _) in enumerate(statements) if sql.startswith("UPDATE app_users SET igreja_id"))
    assert ops < docs < detach
    assert statements[ops][1] == statements[docs][1] == {"igreja_id": tenant}
    assert not any(sql.startswith("DELETE FROM app_users") for sql, _ in statements)
    session.delete.assert_called_once_with(church)
    session.commit.assert_not_called()
