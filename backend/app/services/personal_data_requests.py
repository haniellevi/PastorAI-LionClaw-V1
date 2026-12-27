"""Contrato fechado para registro e acompanhamento de pedidos sobre dados pessoais."""

from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal, Protocol
from uuid import UUID, uuid4


@dataclass(frozen=True)
class SubjectScope:
    church_id: UUID
    person_id: UUID


@dataclass(frozen=True)
class RequestReceipt:
    protocol: UUID
    status: Literal["recebido", "em_analise"]
    registered_at: datetime


class RequestUnavailable(RuntimeError):
    """O registro durável ainda está indisponível."""


class RequestAccessDenied(RuntimeError):
    """Resposta comum para escopo não autorizado ou protocolo ausente."""


class RequestUnit(Protocol):
    """Unidade vinculada à sessão e à igreja autenticadas pelo futuro adaptador."""

    def authorizes(self, scope: SubjectScope) -> bool:
        """Revalidar sessão, papel vigente e capacidade sobre a Pessoa na igreja."""
        ...

    def register_once(
        self, scope: SubjectScope, key: UUID, receipt: RequestReceipt
    ) -> RequestReceipt:
        """Inserir atomicamente ou devolver o recibo existente pela chave no escopo."""
        ...

    def find(self, scope: SubjectScope, protocol: UUID) -> RequestReceipt | None:
        """Buscar usando a igreja, a Pessoa e o protocolo juntos."""
        ...


Transaction = Callable[[], AbstractContextManager[RequestUnit]]


def _transact(transaction: Transaction | None, enabled: bool) -> AbstractContextManager[RequestUnit]:
    if enabled is not True or transaction is None:
        raise RequestUnavailable
    return transaction()


def open_request(
    scope: SubjectScope,
    idempotency_key: UUID,
    *,
    enabled: bool = False,
    transaction: Transaction | None = None,
) -> RequestReceipt:
    """O recibo só sai após confirmação da transação."""
    with _transact(transaction, enabled) as unit:
        if unit.authorizes(scope) is not True:
            raise RequestAccessDenied
        receipt = unit.register_once(
            scope, idempotency_key, RequestReceipt(uuid4(), "recebido", datetime.now(UTC)),
        )
    return receipt


def read_request(
    scope: SubjectScope,
    protocol: UUID,
    *,
    enabled: bool = False,
    transaction: Transaction | None = None,
) -> RequestReceipt:
    with _transact(transaction, enabled) as unit:
        if unit.authorizes(scope) is not True:
            raise RequestAccessDenied
        receipt = unit.find(scope, protocol)
        if receipt is None:
            raise RequestAccessDenied
    return receipt
