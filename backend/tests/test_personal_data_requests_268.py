from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import asdict
from threading import Lock
from uuid import uuid4

import pytest
from app.services.personal_data_requests import (
    RequestAccessDenied,
    RequestUnavailable,
    SubjectScope,
    open_request,
    read_request,
)


class MemoryUnit:
    def __init__(self, scope):
        self.scope = scope
        self.authorized = True
        self.records = {}
        self.lock = Lock()

    @contextmanager
    def transaction(self):
        with self.lock:
            yield self

    def authorizes(self, scope):
        return self.authorized and scope == self.scope

    def register_once(self, scope, key, receipt):
        return self.records.setdefault((scope, key), receipt)

    def find(self, scope, protocol):
        return next(
            (record for (owner, _), record in self.records.items()
             if owner == scope and record.protocol == protocol),
            None,
        )


def test_closed_without_storage_and_without_explicit_activation():
    scope = SubjectScope(uuid4(), uuid4())
    with pytest.raises(RequestUnavailable):
        open_request(scope, uuid4(), enabled=True)
    unit = MemoryUnit(scope)
    with pytest.raises(RequestUnavailable):
        open_request(scope, uuid4(), transaction=unit.transaction)
    assert not unit.records


def test_concurrent_repeat_issues_one_minimal_receipt():
    scope = SubjectScope(uuid4(), uuid4())
    unit = MemoryUnit(scope)
    key = uuid4()

    def register(_):
        return open_request(scope, key, transaction=unit.transaction, enabled=True)

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = pool.map(register, range(2))
    assert first == second
    assert len(unit.records) == 1
    assert set(asdict(first)) == {"protocol", "status", "registered_at"}
    assert first.status == "recebido"


def test_scope_and_permission_are_checked_again_for_read_and_retry():
    scope = SubjectScope(uuid4(), uuid4())
    unit = MemoryUnit(scope)
    options = {"transaction": unit.transaction, "enabled": True}
    key = uuid4()
    receipt = open_request(scope, key, **options)
    assert read_request(scope, receipt.protocol, **options) == receipt
    for other in (SubjectScope(uuid4(), scope.person_id), SubjectScope(scope.church_id, uuid4())):
        with pytest.raises(RequestAccessDenied):
            read_request(other, receipt.protocol, **options)
    unit.authorized = False
    with pytest.raises(RequestAccessDenied):
        open_request(scope, key, **options)
    with pytest.raises(RequestAccessDenied):
        read_request(scope, receipt.protocol, **options)
    assert len(unit.records) == 1


def test_failure_at_commit_does_not_return_a_protocol():
    scope = SubjectScope(uuid4(), uuid4())
    unit = MemoryUnit(scope)

    @contextmanager
    def fail_commit():
        staged = MemoryUnit(scope)
        yield staged
        raise RequestUnavailable

    with pytest.raises(RequestUnavailable):
        open_request(scope, uuid4(), enabled=True, transaction=fail_commit)
    assert not unit.records
