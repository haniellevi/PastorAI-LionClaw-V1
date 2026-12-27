"""Provas locais de descendências, com linhas fictícias e sem DDL."""

import sqlite3
from contextlib import closing
from types import SimpleNamespace
from uuid import UUID

import pytest
from fastapi import HTTPException
from sqlalchemy.dialects.sqlite import dialect

from app.deps import CurrentUser
from app.routers.cells import descendencias


def uid(number):
    return UUID(int=number)


class TreeSession:
    def __init__(self, rows):
        self.rows = rows

    def execute(self, statement):
        query = statement.compile(dialect=dialect(), compile_kwargs={"literal_binds": True})
        placeholders = ", ".join("(?, ?, ?, ?, ?, ?)" for _ in self.rows)
        params = [
            value
            for person, church, parent, archived in self.rows
            for value in (
                uid(person).hex,
                uid(church).hex,
                f"Pessoa {person}",
                "membro",
                uid(parent).hex if parent else None,
                "2026-12-01" if archived else None,
            )
        ]
        with closing(sqlite3.connect(":memory:")) as connection:
            rows = connection.execute(
                "WITH pessoas(id, igreja_id, nome, tipo, lider_id, arquivada_em) "
                f"AS (VALUES {placeholders}) {query}",
                params,
            ).fetchall()
        return SimpleNamespace(
            all=lambda: [(UUID(pid), name, kind, UUID(parent) if parent else None)
                         for pid, name, kind, parent in rows]
        )


def tree(rows, root=None, *, role="admin"):
    actor = CurrentUser(
        app_user_id=str(uid(90)),
        clerk_user_id="fixture",
        igreja_id=str(uid(1)),
        email="admin@example.invalid",
        nome="Admin fictício",
        roles=frozenset({role}),
    )
    return descendencias(root_id=root, db=TreeSession(rows), current_user=actor)


def test_hierarquia_preserva_ramo_e_isola_igrejas():
    rows = [(10, 1, None, False), (11, 1, 10, False), (12, 1, 11, False),
            (20, 2, None, False), (21, 2, 10, False)]
    root, = tree(rows)
    child, = root.children
    grandchild, = child.children
    assert (root.id, child.id, grandchild.id) == tuple(str(uid(n)) for n in (10, 11, 12))
    assert grandchild.children == []
    with pytest.raises(HTTPException) as error:
        tree(rows, str(uid(20)))
    assert error.value.status_code == 404


def test_arquivados_nao_aparecem_na_floresta_nem_no_ramo():
    rows = [(10, 1, None, False), (11, 1, 10, True), (12, 1, None, True)]
    assert [(node.id, node.children) for node in tree(rows)] == [(str(uid(10)), [])]


@pytest.mark.parametrize("rows", [
    [(10, 1, 10, False)],
    [(10, 1, 11, False), (11, 1, 10, False)],
], ids=["auto-vinculo", "ciclo-de-dois"])
def test_raiz_em_ciclo_termina_sem_repetir_pessoas(rows):
    def ids(nodes):
        return [person for node in nodes for person in [node.id, *ids(node.children)]]

    result = ids(tree(rows, str(uid(10))))
    assert result == [str(uid(row[0])) for row in rows]


@pytest.mark.parametrize("role", ["admin", "lider_celula"])
def test_raiz_arquivada_indistinguivel_de_raiz_inexistente(monkeypatch, role):
    monkeypatch.setattr("app.routers.cells._actor_pessoa_id", lambda *_: str(uid(10)))
    for rows in ([(10, 1, None, True)], [(11, 1, None, False)]):
        with pytest.raises(HTTPException) as error:
            tree(rows, str(uid(10)), role=role)
        assert (error.value.status_code, error.value.detail) == (404, "Raiz não encontrada")
    if role == "lider_celula":
        assert tree([(10, 1, None, True)], role=role) == []


@pytest.mark.parametrize("parent", [[(11, 1, 10, True)], []], ids=["arquivado", "ausente"])
def test_filho_ativo_preserva_vinculo_sem_virar_raiz(parent):
    rows = [(10, 1, None, False), (12, 1, 11, False), *parent]
    assert [(node.id, node.children) for node in tree(rows)] == [(str(uid(10)), [])]
    assert [node.id for node in tree(rows, str(uid(12)))] == [str(uid(12))]


def test_lider_nao_pode_abrir_raiz_fora_do_escopo(monkeypatch):
    monkeypatch.setattr("app.routers.cells._actor_pessoa_id", lambda *_: str(uid(10)))
    rows = [(10, 1, None, False), (11, 1, 10, True), (12, 1, 11, False),
            (20, 1, None, False)]
    root, = tree(rows, role="lider_celula")
    assert root.id == str(uid(10))
    assert root.children == []
    for person in (12, 20):
        with pytest.raises(HTTPException) as error:
            tree(rows, str(uid(person)), role="lider_celula")
        assert error.value.status_code == 404
