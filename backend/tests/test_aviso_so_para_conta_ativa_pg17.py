"""Aviso da equipe pelo WhatsApp só vai para conta ativa, em PostgreSQL 17.

Opt-in via ``RLS_TEST_DATABASE_URL`` (guard D5.1 de ``conftest_rls``). O cadastro é o de
``test_salvar_ao_mesmo_tempo_pg17``. Dados fictícios, com o DDD 20, que não existe.

Revogar o acesso não tira o papel nem desliga a ficha, e a conta convidada pode ter os
dois antes de ativar. A regra é a que o app já usa para escolher alguém da equipe: a conta
precisa estar ativa. A antiga, sem situação gravada, vale como ativa.

A primeira cobrança de um atraso é só do responsável pela pendência, nunca da pessoa que
está sendo cuidada. Sem responsável ativo com telefone, ninguém recebe nessa hora.
"""
from __future__ import annotations

import datetime as dt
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
PESSOA_CUIDADA, COORDENACAO = "20900000005", "20900000006"

# Horas, desde a criação, até a primeira cobrança e até subir para a coordenação. A conexão
# é cobrada por dois caminhos: o item da fila e a própria consolidação.
PRAZOS = {
    "relatorio": (2, 4),
    "conectar_celula": (24, 36),
    "consolidacao": (24, 36),
    "fonovisita": (24, 48),
}


class _WhatsApp:
    """Anota para quem a mensagem sairia. Nada sai deste computador."""

    def __init__(self) -> None:
        self.telefones: list[str] = []

    def send_text(self, _instancia, telefone, _texto, *, igreja_id) -> bool:
        self.telefones.append(telefone)
        return True


def _pessoa_com_telefone(engine, igreja, telefone) -> uuid.UUID:  # noqa: F811
    pessoa = uuid.uuid4()
    _executar(engine, "insert into pessoas(id, igreja_id, nome, telefone, tipo) "
              "values (:p, :i, 'Pessoa Fictícia', :f, 'membro')",
              p=pessoa, i=igreja, f=telefone)
    return pessoa


def _igreja_com_equipe(engine, papel) -> tuple[uuid.UUID, dict]:  # noqa: F811
    """Igreja com WhatsApp e o id das quatro contas, todas com o mesmo papel."""
    igreja, contas = _igreja(engine), {}
    _executar(engine, "insert into whatsapp_connections(igreja_id, instance) "
              "values (:i, 'instancia-ficticia')", i=igreja)
    for nome, (situacao, telefone) in CONTAS.items():
        pessoa = _pessoa_com_telefone(engine, igreja, telefone)
        contas[nome] = _conta(engine, igreja, papel, pessoa=pessoa, status=situacao)["id"]
    return igreja, contas


def _pendencia(engine, igreja, tipo, responsavel, criada) -> None:  # noqa: F811
    """Pendência sem solução, sobre uma pessoa que tem o próprio telefone."""
    pessoa = _pessoa_com_telefone(engine, igreja, PESSOA_CUIDADA)
    if tipo == "consolidacao":
        _executar(engine, "insert into consolidacoes(igreja_id, pessoa_id, tipo, responsavel_id, "
                  "prazo_conexao) values (:i, :p, 'individual', :r, :z)",
                  i=igreja, p=pessoa, r=responsavel, z=criada + dt.timedelta(hours=24))
    else:
        _executar(engine, "insert into work_queue_items(igreja_id, tipo, titulo, status, "
                  "pessoa_id, responsavel_id, created_at) "
                  "values (:i, :t, 'Pendência fictícia', :s, :p, :r, :c)",
                  i=igreja, t=tipo, s="assumido" if responsavel else "aberto", p=pessoa,
                  r=responsavel, c=criada)


@contextmanager
def _sessao(engine, igreja) -> Iterator[Session]:  # noqa: F811
    """Sessão presa à igreja e com RLS, como a das rotinas do servidor."""
    with Session(engine, autoflush=False, expire_on_commit=False) as db:
        mark_tenant_scoped(db, igreja, source="teste")
        yield db


def _donos(telefones) -> list[str]:
    dono = {telefone: nome for nome, (_, telefone) in CONTAS.items()}
    dono |= {PESSOA_CUIDADA: "pessoa cuidada", COORDENACAO: "coordenação"}
    return sorted(dono[telefone] for telefone in telefones)


@pytest.mark.parametrize("tipo", PRAZOS)
@pytest.mark.parametrize("responsavel", [*CONTAS, "sem_ficha", "ninguem"])
def test_primeira_cobranca_vai_so_ao_responsavel_ativo(engine, responsavel, tipo):  # noqa: F811
    igreja, contas = _igreja_com_equipe(engine, "lider_celula")
    contas |= {"sem_ficha": _conta(engine, igreja, "lider_celula")["id"], "ninguem": None}
    _conta(engine, igreja, "pastor", pessoa=_pessoa_com_telefone(engine, igreja, COORDENACAO))
    criada = dt.datetime(2026, 1, 10, 12, tzinfo=dt.UTC)
    _pendencia(engine, igreja, tipo, contas[responsavel], criada)
    cobranca, subida = (criada + dt.timedelta(hours=horas) for horas in PRAZOS[tipo])
    minuto, dia = dt.timedelta(minutes=1), dt.timedelta(days=1)

    recebeu = []
    for agora in (cobranca, subida - minuto, subida, subida + dia):
        whatsapp = _WhatsApp()
        with _sessao(engine, igreja) as db:
            SlaEngine(whatsapp).run_for_igreja(db, igreja, agora)
        recebeu.append(_donos(whatsapp.telefones))

    cobrados = [responsavel] if responsavel in RECEBEM else []
    assert recebeu == [cobrados, [], ["coordenação"], []]
    assert _executar(engine, "select count(*) from work_queue_items where igreja_id = :i "
                     "and tipo = 'atendimento'", i=igreja) == [(1,)]


@pytest.mark.parametrize("papel", ["pastor", "lider_g12"])
def test_cobranca_de_atraso_chega_so_a_coordenacao_ativa(engine, papel):  # noqa: F811
    igreja, _ = _igreja_com_equipe(engine, papel)
    _executar(engine, "insert into work_queue_items(igreja_id, tipo, titulo, status, created_at) "
              "values (:i, 'relatorio', 'Relatório fictício', 'aberto', now() - interval '3 days')",
              i=igreja)
    whatsapp = _WhatsApp()
    with _sessao(engine, igreja) as db:
        SlaEngine(whatsapp).run_for_igreja(db, igreja)
    assert _donos(whatsapp.telefones) == RECEBEM


def test_mudanca_de_plano_chega_so_ao_administrador_ativo(engine):  # noqa: F811
    igreja, _ = _igreja_com_equipe(engine, "admin")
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
    (igreja, _), evento = _igreja_com_equipe(engine, papel), uuid.uuid4()
    _executar(engine, "insert into events(id, igreja_id, titulo, data, publico_alvo) "
              "values (:e, :i, 'Evento fictício', '2026-01-10', :a)",
              e=evento, i=igreja, a=[publico])
    with _sessao(engine, igreja) as db:
        audiencia = resolve_event_notification_recipients(db, evento, igreja)
    assert _donos(destino.telefone for destino in audiencia.recipients) == RECEBEM
