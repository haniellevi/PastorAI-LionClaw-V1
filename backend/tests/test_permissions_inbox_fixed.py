"""B3 (decisão de 12/11/2026): Conversas só para os papéis fixos da inbox."""

from __future__ import annotations

import pytest

from app.domain.conversations import INBOX_ROLES
from app.domain.permissions import (
    DEFAULT_PERMISSIONS,
    INBOX_SCREEN,
    can_access_screen,
    screens_for_role,
)


@pytest.mark.parametrize("role", ["membro", "lider_mult", "secretaria"])
def test_saved_matrix_cannot_grant_inbox_outside_fixed_roles(role: str) -> None:
    matrix = {role: {INBOX_SCREEN, "calendario"}}
    assert INBOX_SCREEN not in screens_for_role(role, matrix)
    assert can_access_screen(frozenset({role}), INBOX_SCREEN, matrix) is False
    if role in DEFAULT_PERMISSIONS:
        assert "calendario" in screens_for_role(role, matrix)


def test_non_inbox_role_grant_does_not_ride_along_when_fixed_role_loses_inbox() -> None:
    """Remoção de `inbox` em papel fixo não pode vazar por carona de `membro`."""
    matrix = {
        "operador": {"dashboard", "ganhar"},
        "membro": {"dashboard", INBOX_SCREEN},
    }
    assert (
        can_access_screen(frozenset({"operador", "membro"}), INBOX_SCREEN, matrix)
        is False
    )
    assert (
        can_access_screen(frozenset({"operador", "membro"}), "ganhar", matrix)
        is True
    )


@pytest.mark.parametrize("role", sorted(INBOX_ROLES))
def test_fixed_roles_keep_inbox_by_default_and_matrix_can_remove(role: str) -> None:
    assert can_access_screen(frozenset({role}), INBOX_SCREEN, {}) is True
    assert can_access_screen(frozenset({role}), INBOX_SCREEN, {role: {INBOX_SCREEN}}) is True
    # A remoção feita pelo admin continua valendo: nada é ampliado.
    assert can_access_screen(frozenset({role}), INBOX_SCREEN, {role: {"dashboard"}}) is False


def test_no_new_role_gains_inbox_against_defaults() -> None:
    for role, screens in DEFAULT_PERMISSIONS.items():
        assert (INBOX_SCREEN in screens_for_role(role, {})) is (INBOX_SCREEN in screens)
