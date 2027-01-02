"""Excluir igreja em que alguém já saiu de uma célula, pelas rotas reais.

Opt-in via ``RLS_TEST_DATABASE_URL`` (guard D5.1 de ``conftest_rls``). A Central tira ou muda o
membro em ``/cells``, ou aprova o pedido do líder; o painel master exclui em ``/admin/igrejas``.
Igreja e pessoas são as de ``test_ensaio_pedidos_celula_pg17``. Provedores de fora são dublês.
Dados fictícios.
"""
from __future__ import annotations

import uuid
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from sqlalchemy import inspect

from app.config import get_settings
from app.db.models import CelulaMembroEvento
from app.services.asaas import get_asaas_client
from app.services.evolution import get_evolution_client
from app.services.storage import get_storage
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_cap07a_responsabilidades_pg17 import _auth
from tests.test_cap20_u1_pg17 import _platform_account, engine, template  # noqa: F401
from tests.test_ensaio_pedidos_celula_pg17 import _cenario
from tests.test_salvar_ao_mesmo_tempo_pg17 import _executar, http  # noqa: F401

pytestmark = pytest.mark.rls_integration

PEDIDOS = "/enviar/pedidos-lideranca"


def _igreja_com_saida(engine, http, como) -> SimpleNamespace:  # noqa: F811
    """Alguém sai da célula da Lia. A agenda semanal entra quando está no esquema."""
    cena = _cenario(engine)
    if inspect(engine).has_table("celula_agenda_semanal", schema="public"):
        _executar(engine, "insert into celula_agenda_semanal(igreja_id, celula_id, segunda, registrado_em) "
                  "select igreja_id, id, '2026-12-28', now() from celulas where igreja_id = :i", i=cena.igreja)
    if como == "passar a liderar":
        pedido = {"id": str(uuid.uuid4()), "pessoa_id": str(cena.nina["pessoa"]), "celula_id": str(cena.celula)}
        assert http.post(PEDIDOS, json=pedido, headers=cena.lia["headers"]).status_code == 201
        resposta = http.post(f"{PEDIDOS}/{pedido['id']}/aprovar", headers=cena.rute["headers"])
    else:
        corpo = {"pessoaId": str(cena.ana),
                 **({"celula_destino_id": str(cena.outra)} if como == "transferir" else {})}
        resposta = http.post(f"/cells/{cena.celula}/membros/{como}", json=corpo, headers=cena.rute["headers"])
    assert resposta.is_success, resposta.text
    return cena


def _linhas(engine, cena) -> dict[str, int]:  # noqa: F811
    """Quantas linhas a igreja ainda tem, em toda tabela que diz de que igreja é."""
    tabelas = _executar(engine, """
        select table_name from information_schema.columns join information_schema.tables
          using (table_schema, table_name)
        where table_schema = 'public' and column_name = 'igreja_id' and table_type = 'BASE TABLE'""")
    contas = {tabela: _executar(engine, f"select count(*) from {tabela} where igreja_id = :i", i=cena.igreja)
              for (tabela,) in tabelas}
    return {tabela: total for tabela, [(total,)] in contas.items() if total}


@pytest.mark.parametrize(("como", "conta_master"), [
    ("remover", False), ("transferir", False), ("passar a liderar", False), ("remover", True)])
def test_igreja_em_que_alguem_saiu_de_celula_e_excluida(engine, http, monkeypatch, como, conta_master):  # noqa: F811
    monkeypatch.setattr(get_settings(), "celulas_pedidos_lideranca_enabled", True)
    for provedor in (get_asaas_client, get_evolution_client, get_storage):
        http.app.dependency_overrides[provedor] = lambda: Mock()
    _platform_account(engine, "admin_b")
    cena, vizinha = (_igreja_com_saida(engine, http, como) for _ in range(2))
    if conta_master:  # quem mexeu na célula também entra no painel master: a conta dela fica
        _executar(engine, "insert into platform_admins(app_user_id, email) values (:u, 'rute@example.invalid')",
                  u=cena.rute["id"])
    antes = _linhas(engine, vizinha)
    assert _linhas(engine, cena) == antes and antes["celula_membro_evento"] == 1

    resposta = http.delete(f"/admin/igrejas/{cena.igreja}", headers=_auth("admin_b"))

    assert resposta.status_code == 204, resposta.text
    assert _linhas(engine, cena) == {}
    assert _executar(engine, "select count(*) from igrejas where id = :i", i=cena.igreja) == [(0,)]
    assert _linhas(engine, vizinha) == antes
    assert _executar(engine, "select igreja_id, pessoa_id from app_users where id = :u",
                     u=cena.rute["id"]) == ([(None, None)] if conta_master else [])


def test_registro_da_saida_fica_sem_a_ficha_apagada(engine, http):  # noqa: F811
    cena = _igreja_com_saida(engine, http, "remover")
    _executar(engine, "delete from pessoas where id = :p", p=cena.ana)

    assert _executar(engine, "select pessoa_id, celula_origem_id, acao, actor_id from celula_membro_evento "
                     "where igreja_id = :i", i=cena.igreja) == [
        (None, cena.celula, "removido", cena.rute["pessoa"])]
    # O programa e o banco dizem o mesmo sobre o que pode ficar vazio.
    assert {coluna.name: coluna.nullable for coluna in CelulaMembroEvento.__table__.columns} == dict(
        _executar(engine, "select column_name, is_nullable = 'YES' from information_schema.columns "
                  "where table_schema = 'public' and table_name = 'celula_membro_evento'"))
