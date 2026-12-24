"""Aviso que sai por causa do papel só vai para conta ativa, em PostgreSQL 17.

Opt-in via ``RLS_TEST_DATABASE_URL`` (guard D5.1 de ``conftest_rls``). O cadastro é o de
``test_salvar_ao_mesmo_tempo_pg17``. Dados fictícios, com o DDD 20, que não existe.

Revogar o acesso não tira o papel nem desliga a ficha, e a conta convidada pode ter os
dois antes de ativar. A regra é a que o app já usa para escolher alguém da equipe: a conta
precisa estar ativa. A antiga, sem situação gravada, vale como ativa.
"""
from __future__ import annotations

import uuid
from collections.abc import Iterator
from contextlib import contextmanager

import pytest
from sqlalchemy.orm import Session

from app.db.tenant_session import mark_tenant_scoped
from app.services.billing_worker import notify_autoupgrade
from app.services.event_recipients import resolve_event_notification_recipients
from app.services.sla_engine import SlaEngine
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_cap20_u1_pg17 import engine, template  # noqa: F401 - fixtures reutilizadas
from tests.test_salvar_ao_mesmo_tempo_pg17 import _conta, _executar, _igreja

pytestmark = pytest.mark.rls_integration

# Uma conta em cada situação gravada, com o telefone da própria ficha.
CONTAS = {
    "ativa": ("ativo", "20900000001"),
    "antiga": (None, "20900000002"),
    "convidada": ("convidado", "20900000003"),
    "revogada": ("revogado", "20900000004"),
}
RECEBEM = ["antiga", "ativa"]


class _WhatsApp:
    """Anota para quem a mensagem sairia. Nada sai deste computador."""

    def __init__(self) -> None:
        self.telefones: list[str] = []

    def send_text(self, _instancia, telefone, _texto, *, igreja_id) -> bool:
        self.telefones.append(telefone)
        return True


def _igreja_com_equipe(engine, papel) -> uuid.UUID:  # noqa: F811
    """Igreja com WhatsApp e as quatro contas, todas com o mesmo papel."""
    igreja = _igreja(engine)
    _executar(engine, "insert into whatsapp_connections(igreja_id, instance) "
              "values (:i, 'instancia-ficticia')", i=igreja)
    for situacao, telefone in CONTAS.values():
        pessoa = uuid.uuid4()
        _executar(engine, "insert into pessoas(id, igreja_id, nome, telefone, tipo) "
                  "values (:p, :i, 'Pessoa Fictícia', :f, 'membro')",
                  p=pessoa, i=igreja, f=telefone)
        _conta(engine, igreja, papel, pessoa=pessoa, status=situacao)
    return igreja


@contextmanager
def _sessao(engine, igreja) -> Iterator[Session]:  # noqa: F811
    """Sessão presa à igreja e com RLS, como a das rotinas do servidor."""
    with Session(engine, autoflush=False, expire_on_commit=False) as db:
        mark_tenant_scoped(db, igreja, source="teste")
        yield db


def _donos(telefones) -> list[str]:
    conta = {telefone: nome for nome, (_, telefone) in CONTAS.items()}
    return sorted(conta[telefone] for telefone in telefones)


@pytest.mark.parametrize("papel", ["pastor", "lider_g12"])
def test_cobranca_de_atraso_chega_so_a_coordenacao_ativa(engine, papel):  # noqa: F811
    igreja = _igreja_com_equipe(engine, papel)
    _executar(engine, "insert into work_queue_items(igreja_id, tipo, titulo, status, created_at) "
              "values (:i, 'relatorio', 'Relatório fictício', 'aberto', now() - interval '3 days')",
              i=igreja)
    whatsapp = _WhatsApp()
    with _sessao(engine, igreja) as db:
        SlaEngine(whatsapp).run_for_igreja(db, igreja)
    assert _donos(whatsapp.telefones) == RECEBEM


def test_mudanca_de_plano_chega_so_ao_administrador_ativo(engine):  # noqa: F811
    igreja = _igreja_com_equipe(engine, "admin")
    _executar(engine, "insert into subscriptions(igreja_id, plano, status) "
              "values (:i, '101_200', 'ativa')", i=igreja)
    whatsapp = _WhatsApp()
    with _sessao(engine, igreja) as db:
        notify_autoupgrade(db, igreja, whatsapp, operation_id=uuid.uuid4())
    assert _donos(whatsapp.telefones) == RECEBEM


@pytest.mark.parametrize(
    ("publico", "papel"), [("pastores", "pastor"), ("g12_pastoral", "lider_g12")]
)
def test_publico_do_evento_por_papel_so_tem_conta_ativa(engine, publico, papel):  # noqa: F811
    igreja, evento = _igreja_com_equipe(engine, papel), uuid.uuid4()
    _executar(engine, "insert into events(id, igreja_id, titulo, data, publico_alvo) "
              "values (:e, :i, 'Evento fictício', '2026-01-10', :a)",
              e=evento, i=igreja, a=[publico])
    with _sessao(engine, igreja) as db:
        audiencia = resolve_event_notification_recipients(db, evento, igreja)
    assert _donos(destino.telefone for destino in audiencia.recipients) == RECEBEM
