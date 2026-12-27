"""WhatsApp só para a equipe: a conversa inteira, com banco e RLS de verdade.

Fila, worker, robô e cliente da Evolution são os de produção, com todas as
travas reais. Só a rede da Evolution e a IA são simuladas. Telefones e igrejas
são inventados.
"""

from __future__ import annotations

import datetime as dt
import json
import time
import uuid
from functools import partial
from types import SimpleNamespace

import httpx
import pytest
from sqlalchemy import event, select, update

from app.agent import runtime as agent_runtime
from app.config import get_settings
from app.db.models import (
    AgentConfig,
    AgentConversationLog,
    AppUser,
    Base,
    ConsentRecord,
    Conversation,
    Igreja,
    LlmCredential,
    Message,
    Pessoa,
    WhatsappConnection,
    WorkQueueItem,
)
from app.deps import CurrentUser
from app.domain.consent import term_text
from app.routers import conversations, work_queue
from app.services.evolution import EvolutionClient
from app.services.llm import LLMUsage
from app.workers import queue_worker
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_messages_inbound_idempotency import _factory, msg_engine_fx  # noqa: F401
from tests.test_whatsapp_equipe import (  # noqa: F401
    _EQUIPE,
    _FORA,
    _OUTRA,
    _PILOTO,
    _travas_reais,
)
from tests.test_whatsapp_worker import FakeRedis

pytestmark = pytest.mark.rls_integration

_JID = f"{_EQUIPE}@s.whatsapp.net"
_LIDER = uuid.UUID("33333333-3333-3333-3333-333333333333")
_IA = "Resposta da IA"
_OBRIGADO = "Obrigado! Seu consentimento foi registrado. Como posso te ajudar hoje?"


@pytest.fixture
def banco(msg_engine_fx):  # noqa: F811
    """Tabelas da produção com RLS ligada e FORÇADA por igreja."""
    with msg_engine_fx.begin() as conn:
        for tabela in Base.metadata.sorted_tables:
            if "igreja_id" not in tabela.c:
                continue
            for comando in (
                "alter table {0} enable row level security",
                "alter table {0} force row level security",
                "create policy tenant_isolation on {0} for all "
                "using (igreja_id = current_igreja_id()) "
                "with check (igreja_id = current_igreja_id())",
            ):
                conn.exec_driver_sql(comando.format(tabela.name))
    fabrica = _factory(msg_engine_fx)
    with fabrica() as sessao:
        for igreja_id, instancia in ((_PILOTO, "igreja-a"), (_OUTRA, "igreja-b")):
            sessao.add(Igreja(id=uuid.UUID(igreja_id), nome=f"Igreja {instancia}"))
            sessao.flush()
            sessao.add_all(
                [
                    WhatsappConnection(igreja_id=igreja_id, instance=instancia),
                    AgentConfig(igreja_id=igreja_id, comportamento="x", ativo=True),
                    LlmCredential(
                        igreja_id=igreja_id,
                        provedor="sintetico",
                        modelo="sintetico",
                        api_key_encrypted="sintetico",
                        validado=True,
                        ativo=True,
                    ),
                ]
            )
        sessao.commit()
    return fabrica


class _Conversa:
    """Manda mensagens pelo webhook e guarda tudo que tentou sair."""

    def __init__(self, banco, monkeypatch, **config) -> None:
        self.banco = banco
        self.http: list[httpx.Request] = []
        self.saidas: list[tuple[str, str]] = []
        self.prompts: list[str] = []
        self.evolution_fora_do_ar = False
        self.conexao_cai_depois_do_envio = False
        self._relogio = time.time()
        self._numero = 0

        ajustes = {
            "allow_real_sends": True,
            "whatsapp_piloto_igreja_ids": _PILOTO,
            "whatsapp_equipe_telefones": _EQUIPE,
            "evolution_api_url": "http://evo.invalid",
            "evolution_api_key": "sintetico",
            **config,
        }
        for nome, valor in ajustes.items():
            monkeypatch.setattr(get_settings(), nome, valor)
        self.termo = term_text(get_settings().agent_term_version, "Igreja igreja-a")

        class _IaSimulada:
            def __init__(eu, *_args) -> None:
                pass

            def complete(eu, sistema: str, usuario: str):
                self.prompts.append(sistema + usuario)
                return SimpleNamespace(texto=_IA, usage=LLMUsage("sintetico", 1, 1, 0.0))

        monkeypatch.setattr(agent_runtime, "LLMClient", _IaSimulada)
        monkeypatch.setattr(agent_runtime, "decrypt_secret", lambda _v: "sintetico")

        self.evolution = EvolutionClient(get_settings())
        rede = httpx.Client(
            transport=httpx.MockTransport(self._responder), base_url="http://evo.invalid"
        )
        monkeypatch.setattr(self.evolution, "_http_client", lambda _base: rede)
        self.redis = FakeRedis()
        self.fila = queue_worker.WebhookQueue(
            redis_client=self.redis, clock=lambda: self._relogio
        )
        self.fila.register_worker("w")
        self.worker = queue_worker.QueueWorker(
            queue=self.fila,
            session_factory=banco,
            worker_id="w",
            agent_runner=partial(
                queue_worker.run_agent_for_message, evolution_client=self.evolution
            ),
        )

    def _responder(self, request: httpx.Request) -> httpx.Response:
        self.http.append(request)
        if request.method == "GET":
            nome = request.url.params["instanceName"]
            return httpx.Response(200, json=[{"name": nome, "connectionStatus": "open"}])
        if self.evolution_fora_do_ar:
            return httpx.Response(503)
        corpo = json.loads(request.content)
        self.saidas.append((corpo["number"], corpo["text"]))
        if self.conexao_cai_depois_do_envio:
            raise httpx.RemoteProtocolError("simulada", request=request)
        return httpx.Response(201, json={})

    def chega(
        self,
        texto: str,
        *,
        jid: str = _JID,
        idade: float | None = 0,
        instancia: str = "igreja-a",
        da_igreja: bool = False,
        repetida: bool = False,
    ) -> list[str]:
        """Entrega uma mensagem e devolve o que saiu por causa dela.

        ``repetida``: a Evolution entrega de novo a mesma mensagem.
        """
        antes = len(self.saidas)
        self._numero += not repetida
        dados = {
            "key": {"remoteJid": jid, "fromMe": da_igreja, "id": f"m{self._numero}"},
            "message": {"conversation": texto},
        }
        if idade is not None:
            dados["messageTimestamp"] = int(time.time() - idade)
        self.fila.enqueue(
            {"event": "messages.upsert", "instance": instancia, "data": dados}
        )
        while True:
            bruto = self.fila.claim("w", timeout=0)
            if bruto is not None:
                self.worker._handle_raw(bruto)
                continue
            agendadas = self.redis.zsets.get(queue_worker.SCHEDULED_RETRY_QUEUE, {})
            if not agendadas:
                break
            self._relogio = min(agendadas.values())
        return [texto for _, texto in self.saidas[antes:]]

    def _lider(self, sessao) -> CurrentUser:
        dados = {"igreja_id": _PILOTO, "nome": "Líder", "email": "lider@example.com"}
        if sessao.get(AppUser, _LIDER) is None:
            sessao.add(AppUser(id=_LIDER, **dados))
            sessao.flush()
        return CurrentUser(
            app_user_id=str(_LIDER),
            clerk_user_id="lider",
            roles=frozenset({"admin"}),
            **dados,
        )

    def anotar(self, texto: str) -> None:
        """A equipe anota algo sobre a pessoa na fila de trabalho."""
        with self.banco() as sessao:
            pessoa = sessao.scalars(select(Pessoa)).one()
            item = WorkQueueItem(
                igreja_id=pessoa.igreja_id,
                pessoa_id=pessoa.id,
                tipo="visita",
                titulo="Visitar",
            )
            sessao.add(item)
            sessao.flush()
            work_queue.send_internal_message(
                str(item.id),
                work_queue.MessageRequest(mensagem=texto),
                db=sessao,
                current_user=self._lider(sessao),
            )

    def responder_pelo_painel(self, texto: str) -> None:
        """A equipe assume, escreve na tela Conversas e devolve para a IA."""
        with self.banco() as sessao:
            lider = self._lider(sessao)
            sessao.execute(update(WhatsappConnection).values(status="online"))
            conversa = sessao.scalars(select(Conversation)).one()
            conversa.estado, conversa.assumido_por = "humano", _LIDER
            sessao.flush()
            conversations.send_message(
                str(conversa.id),
                conversations.SendMessageRequest(texto=texto),
                db=sessao,
                current_user=lider,
                evolution=self.evolution,
            )
            conversa.estado, conversa.assumido_por = "ia", None
            sessao.commit()

    def aceites(self) -> list[str]:
        with self.banco() as sessao:
            return list(
                sessao.scalars(
                    select(ConsentRecord.termo_versao).order_by(ConsentRecord.aceite_em)
                )
            )

    def provas_do_termo(self) -> int:
        with self.banco() as sessao:
            eventos = sessao.scalars(select(AgentConversationLog.evento)).all()
        return eventos.count(f"consent_term_delivered:{_versao()}")

    def guardar_aceite(self, versao: str) -> None:
        """Um registro de consentimento feito fora da conversa."""
        with self.banco() as sessao:
            for pessoa in sessao.scalars(select(Pessoa)):
                sessao.add(
                    ConsentRecord(
                        igreja_id=pessoa.igreja_id,
                        pessoa_id=pessoa.id,
                        termo_versao=versao,
                        aceite_em=dt.datetime.now(dt.UTC),
                    )
                )
            sessao.commit()

    def guardado(self, telefone: str = _FORA) -> dict[str, object]:
        """Tudo que a mensagem de uma pessoa deixou no banco, fora ela mesma."""
        with self.banco() as sessao:
            pessoa = sessao.scalars(
                select(Pessoa).where(Pessoa.telefone == telefone)
            ).one()
            fio = sessao.scalars(
                select(Conversation).where(Conversation.pessoa_id == pessoa.id)
            ).one()
            aceites = sessao.scalars(
                select(ConsentRecord.termo_versao).where(
                    ConsentRecord.pessoa_id == pessoa.id
                )
            )
            eventos = sessao.execute(
                select(AgentConversationLog.evento, AgentConversationLog.payload).where(
                    AgentConversationLog.conversation_id == fio.id
                )
            )
            return {
                "saiu": pessoa.optout,
                "atendimento": (fio.estado, fio.espera_desde),
                "aceites": list(aceites),
                "eventos": [(evento, sorted(dados or {})) for evento, dados in eventos],
            }

    def reservas(self) -> int:
        """Respostas do robô guardadas no banco, mesmo as que não saíram."""
        with self.banco() as sessao:
            return len(
                sessao.scalars(select(Message.id).where(Message.direcao == "out")).all()
            )

    def recebidas(self) -> list[str]:
        with self.banco() as sessao:
            return list(
                sessao.scalars(
                    select(Message.texto)
                    .where(Message.direcao == "in")
                    .order_by(Message.criado_em)
                )
            )


@pytest.fixture
def conversar(banco, monkeypatch):
    return partial(_Conversa, banco, monkeypatch)


def _versao() -> str:
    return get_settings().agent_term_version


@pytest.mark.parametrize("versao", ["v1", "20261201"])
def test_equipe_le_o_termo_aceita_e_conversa(conversar, versao: str) -> None:
    conversa = conversar(agent_term_version=versao)
    assert conversa.chega("oi") == [conversa.termo]
    assert conversa.chega("que dados vocês guardam?") == [conversa.termo]
    assert conversa.chega("Aceito") == [_OBRIGADO]
    assert conversa.chega("Como faço para ajudar?") == [_IA]
    assert conversa.chega("sim") == [_IA]  # depois do aceite é conversa comum
    assert conversa.aceites() == [versao]
    assert {numero for numero, _ in conversa.saidas} == {_EQUIPE}
    assert conversa.provas_do_termo() == 2  # só os dois termos viram prova


def test_ok_solto_antes_do_termo_nao_vale_e_nao_responde(conversar) -> None:
    conversa = conversar()
    assert conversa.chega("ok") == []
    assert conversa.http == [] and conversa.aceites() == []
    assert conversa.chega("oi") == [conversa.termo]
    assert conversa.chega("ok") == [_OBRIGADO]
    assert conversa.aceites() == [_versao()]


def test_ok_escrito_antes_de_o_termo_chegar_nao_vale(conversar) -> None:
    """Duas mensagens seguidas: o "ok" já estava na fila quando o termo saiu."""
    conversa = conversar()
    assert conversa.chega("oi", idade=40) == [conversa.termo]
    assert conversa.chega("ok", idade=30) == []
    assert conversa.aceites() == []
    assert conversa.chega("ok") == [_OBRIGADO]


def test_termo_que_a_evolution_nao_entregou_nao_conta(conversar) -> None:
    conversa = conversar()
    conversa.evolution_fora_do_ar = True
    assert conversa.chega("oi") == []
    conversa.evolution_fora_do_ar = False
    assert conversa.chega("aceito") == [conversa.termo]
    assert conversa.aceites() == []
    assert conversa.chega("aceito") == [_OBRIGADO]


def test_termo_sem_confirmacao_da_evolution_e_mostrado_de_novo(conversar) -> None:
    """A conexão caiu logo depois do envio: a pessoa leu, mas não há prova."""
    conversa = conversar()
    conversa.conexao_cai_depois_do_envio = True
    assert conversa.chega("oi") == [conversa.termo]
    conversa.conexao_cai_depois_do_envio = False
    assert conversa.provas_do_termo() == 0
    assert conversa.chega("aceito") == [conversa.termo]
    assert conversa.aceites() == [] and conversa.provas_do_termo() == 1
    assert conversa.chega("aceito") == [_OBRIGADO]


def test_termo_de_antes_do_sair_nao_vale_depois_de_reativar(conversar) -> None:
    conversa = conversar()
    assert conversa.chega("oi") == [conversa.termo]
    assert conversa.chega("SAIR") == []
    assert conversa.chega("oi") == []
    assert conversa.aceites() == [f"optout:{_versao()}"]

    with conversa.banco() as sessao:  # o painel reativa a pessoa
        sessao.execute(update(Pessoa).values(optout=False))
        sessao.commit()
    conversa.guardar_aceite(f"reoptin:{_versao()}")
    assert conversa.chega("sim") == [conversa.termo]
    assert _versao() not in conversa.aceites()
    assert conversa.chega("sim") == [_OBRIGADO]


def test_sim_a_uma_pergunta_do_celular_da_igreja_nao_e_aceite(conversar) -> None:
    conversa = conversar()
    assert conversa.chega("oi") == [conversa.termo]
    assert conversa.chega("Você vem domingo?", da_igreja=True) == []
    assert conversa.chega("sim") == [conversa.termo]
    assert conversa.aceites() == []
    assert conversa.chega("sim") == [_OBRIGADO]


def test_anotacao_interna_depois_do_termo_nao_anula_o_aceite(conversar) -> None:
    """A pessoa nunca viu a anotação: o "aceito" dela responde ao termo."""
    conversa = conversar()
    assert conversa.chega("oi") == [conversa.termo]
    conversa.anotar("ligar amanhã")
    assert conversa.chega("aceito") == [_OBRIGADO]


def test_anotacao_interna_da_equipe_nao_chega_a_ia(conversar, monkeypatch) -> None:
    """Ela é gravada como saída humana, mas nunca foi enviada à pessoa."""
    from fastapi import HTTPException

    conversa = conversar(allow_real_sends=False)
    assert conversa.evolution.send_text("igreja-a", _JID, "Teste veto") is False
    assert conversa.saidas == []

    def simulated_send(instance, telefone, texto, *, igreja_id=None):
        conversa.saidas.append((telefone, texto))
        return True

    def simulated_agent_send(instance, telefone, texto, *, igreja_id=None, before_send):
        before_send()
        simulated_send(instance, telefone, texto, igreja_id=igreja_id)
        return SimpleNamespace(status="aceito")

    monkeypatch.setattr(conversa.evolution, "send_text", simulated_send)
    monkeypatch.setattr(conversa.evolution, "send_agent_text", simulated_agent_send)
    assert conversa.chega("oi") == [conversa.termo]
    assert conversa.chega("aceito") == [_OBRIGADO]
    conversa.anotar("segredo da equipe")
    before = list(conversa.saidas)
    with pytest.raises(HTTPException) as denied:
        conversa.responder_pelo_painel("recado do painel")
    assert denied.value.status_code == 503
    assert conversa.saidas == before
    with monkeypatch.context() as simulated:
        simulated.setattr(conversations, "get_settings", lambda: SimpleNamespace(
            whatsapp_manual_reply_enabled=True, agent_term_version=get_settings().agent_term_version,
        ))
        conversa.responder_pelo_painel("recado do painel")
    assert len(conversa.saidas) == len(before) + 1
    assert conversa.chega("recado do celular", da_igreja=True) == []
    assert conversa.chega("e agora?") == [_IA]
    assert "segredo da equipe" not in conversa.prompts[-1]
    # O que a pessoa recebeu de verdade continua no histórico.
    assert "recado do painel" in conversa.prompts[-1]
    assert "recado do celular" in conversa.prompts[-1]


def test_falar_de_boleto_ou_empresa_nao_marca_nem_cala_a_pessoa(conversar) -> None:
    conversa = conversar()
    assert conversa.chega("oi") == [conversa.termo]
    assert conversa.chega("aceito") == [_OBRIGADO]
    assert conversa.chega("como pago o boleto do encontro?") == [_IA]
    assert conversa.chega("e o orçamento da empresa do som?") == [_IA]
    with conversa.banco() as sessao:
        assert sessao.scalars(select(Pessoa)).one().sem_interesse is False


def test_termo_de_uma_pessoa_nao_vale_para_outra(conversar) -> None:
    conversa = conversar(whatsapp_equipe_telefones=f"{_EQUIPE},{_FORA}")
    assert conversa.chega("oi") == [conversa.termo]
    assert conversa.chega("ok", jid=f"{_FORA}@s.whatsapp.net") == []
    assert conversa.aceites() == []


def test_aceite_so_vale_para_a_versao_do_termo_que_a_pessoa_leu(conversar) -> None:
    conversa = conversar(agent_term_version="v1")
    assert conversa.chega("oi") == [conversa.termo]
    get_settings().agent_term_version = "v2"
    assert conversa.chega("aceito") == [term_text("v2", "Igreja igreja-a")]
    assert conversa.aceites() == []
    assert conversa.chega("aceito") == [_OBRIGADO]
    assert conversa.aceites() == ["v2"]


def test_termo_visto_em_uma_igreja_nao_vale_na_outra(conversar) -> None:
    conversa = conversar(whatsapp_piloto_igreja_ids=f"{_PILOTO},{_OUTRA}")
    assert conversa.chega("oi") == [conversa.termo]
    assert conversa.chega("ok", instancia="igreja-b") == []
    assert conversa.aceites() == []


def test_aceite_antigo_e_valido_continua_valendo(conversar) -> None:
    conversa = conversar(whatsapp_equipe_telefones="")
    assert conversa.chega("oi") == []
    conversa.guardar_aceite(_versao())
    get_settings().whatsapp_equipe_telefones = _EQUIPE
    assert conversa.chega("oi de novo") == [_IA]


def test_aceite_de_termo_antigo_pede_o_termo_novo(conversar) -> None:
    conversa = conversar(whatsapp_equipe_telefones="")
    assert conversa.chega("oi") == []
    conversa.guardar_aceite("versao-antiga")
    get_settings().whatsapp_equipe_telefones = _EQUIPE
    assert conversa.chega("ok") == []
    assert conversa.chega("oi") == [conversa.termo]


@pytest.mark.parametrize("idade", [0, 36_000], ids=["agora", "10h"])
@pytest.mark.parametrize("texto", ["quero falar com uma pessoa", "quero morrer"])
def test_pedido_de_socorro_vai_para_uma_pessoa_antes_do_aceite(
    conversar, texto: str, idade: float
) -> None:
    conversa = conversar()
    assert conversa.chega(texto, idade=idade) == []
    with conversa.banco() as sessao:
        fila = sessao.scalars(select(Conversation)).one()
        assert fila.estado == "humano" and fila.espera_desde is not None
    assert conversa.chega("oi") == []  # o robô não volta sozinho
    assert conversa.http == []


@pytest.mark.parametrize("idade", [0, 36_000], ids=["agora", "10h"])
def test_sair_antes_do_aceite_e_registrado_em_silencio(conversar, idade: float) -> None:
    conversa = conversar()
    assert conversa.chega("SAIR", idade=idade) == []
    with conversa.banco() as sessao:
        assert sessao.scalars(select(Pessoa)).one().optout is True
    assert conversa.aceites() == [f"optout:{_versao()}"]
    assert conversa.http == []


@pytest.mark.parametrize(
    ("config", "mensagem"),
    [
        (
            {
                "allow_real_sends": False,
                "whatsapp_piloto_igreja_ids": "",
                "whatsapp_equipe_telefones": "",
            },
            {},
        ),
        ({}, {"jid": f"{_FORA}@s.whatsapp.net"}),
        ({"whatsapp_equipe_telefones": ""}, {}),
        ({"whatsapp_equipe_telefones": f"{_EQUIPE},erro"}, {}),
        ({"whatsapp_piloto_igreja_ids": ""}, {}),
        ({}, {"instancia": "igreja-b"}),
        ({}, {"jid": "123456789012345@lid"}),
        ({}, {"jid": f"{_EQUIPE}@lid"}),
        ({}, {"idade": 3_600}),
        ({}, {"idade": None}),
        ({}, {"idade": -3_600}),
    ],
    ids=[
        "envios fechados",
        "fora da lista",
        "lista vazia",
        "lista com erro",
        "sem piloto",
        "outra igreja",
        "codigo interno",
        "codigo interno igual a telefone",
        "mensagem velha",
        "mensagem sem data",
        "mensagem do futuro",
    ],
)
def test_quem_esta_fora_so_fica_guardado_no_painel(
    conversar, caplog, config: dict, mensagem: dict
) -> None:
    """Nem com o termo aceito: o que segura aqui é só a trava por pessoa."""
    conversa = conversar(**config)
    with caplog.at_level("INFO"):
        assert conversa.chega("primeira", **mensagem) == []
        conversa.guardar_aceite(_versao())
        assert conversa.chega("segunda", **mensagem) == []
    assert conversa.http == [] and conversa.prompts == []
    assert conversa.recebidas() == ["primeira", "segunda"]
    with conversa.banco() as sessao:
        assert sessao.scalars(select(Conversation)).one().nao_lidas == 2
    for telefone in (_EQUIPE, _FORA, "123456789012345"):
        assert telefone not in caplog.text


# ---------------------------------------------------------------------------
# SAIR de quem está fora da equipe: marca a pessoa, em silêncio
# ---------------------------------------------------------------------------
_JID_FORA = f"{_FORA}@s.whatsapp.net"
_CODIGO_INTERNO = "123456789012345"


def _so_guardada() -> dict[str, object]:
    return {"saiu": False, "atendimento": ("ia", None), "aceites": [], "eventos": []}


def _saiu() -> dict[str, object]:
    return {
        "saiu": True,
        "atendimento": ("ia", None),
        "aceites": [f"optout:{_versao()}"],
        "eventos": [("optout_inbound_persisted", ["conversationId", "pessoaId"])],
    }


def test_sair_de_fora_deixa_o_mesmo_registro_de_quem_esta_na_lista(conversar) -> None:
    conversa = conversar()
    assert conversa.chega("SAIR") == []
    da_lista = conversa.reservas()
    assert conversa.chega("SAIR", jid=_JID_FORA) == []
    assert conversa.guardado(_FORA) == conversa.guardado(_EQUIPE) == _saiu()
    assert conversa.reservas() == da_lista  # nenhuma para quem está fora
    assert conversa.http == [] and conversa.prompts == []


@pytest.mark.parametrize(
    ("config", "mensagem", "telefone"),
    [
        ({}, {"jid": _JID_FORA, "idade": 36_000}, _FORA),
        ({}, {"jid": _JID_FORA, "idade": None}, _FORA),
        ({}, {"jid": f"{_CODIGO_INTERNO}@lid"}, _CODIGO_INTERNO),
        ({"whatsapp_equipe_telefones": ""}, {}, _EQUIPE),
        ({"whatsapp_equipe_telefones": f"{_EQUIPE},erro"}, {}, _EQUIPE),
        ({"whatsapp_piloto_igreja_ids": ""}, {}, _EQUIPE),
        ({}, {"instancia": "igreja-b"}, _EQUIPE),
        (
            {
                "allow_real_sends": False,
                "whatsapp_piloto_igreja_ids": "",
                "whatsapp_equipe_telefones": "",
            },
            {"jid": _JID_FORA},
            _FORA,
        ),
    ],
    ids=[
        "10h atrasada",
        "sem data",
        "codigo interno",
        "lista vazia",
        "lista com erro",
        "sem piloto",
        "outra igreja",
        "envios fechados",
    ],
)
def test_sair_vale_para_qualquer_pessoa_de_fora_e_nao_responde(
    conversar, caplog, config: dict, mensagem: dict, telefone: str
) -> None:
    conversa = conversar(**config)
    with caplog.at_level("INFO"):
        assert conversa.chega("SAIR", **mensagem) == []
    assert conversa.guardado(telefone) == _saiu()
    assert conversa.recebidas() == ["SAIR"]
    assert conversa.reservas() == 0
    assert conversa.http == [] and conversa.prompts == []
    assert telefone not in caplog.text


def test_repetir_o_sair_de_fora_nao_grava_duas_vezes(conversar) -> None:
    conversa = conversar()
    assert conversa.chega("SAIR", jid=_JID_FORA) == []
    assert conversa.chega("SAIR", jid=_JID_FORA, repetida=True) == []
    assert conversa.chega("sair!", jid=_JID_FORA) == []  # a pessoa insiste
    assert conversa.guardado() == _saiu()
    assert conversa.recebidas() == ["SAIR", "sair!"]


def test_falha_no_meio_do_sair_de_fora_nao_perde_nem_duplica(
    conversar, monkeypatch
) -> None:
    conversa = conversar()
    barrar, falhas = agent_runtime.fence_agent_replies_for_handoff, [1]

    def cair_na_primeira(*args, **kwargs) -> None:
        if falhas:
            raise RuntimeError(f"simulada {falhas.pop()}")
        barrar(*args, **kwargs)

    monkeypatch.setattr(
        agent_runtime, "fence_agent_replies_for_handoff", cair_na_primeira
    )
    assert conversa.chega("SAIR", jid=_JID_FORA) == []
    assert falhas == []
    assert conversa.guardado() == _saiu()
    assert conversa.recebidas() == ["SAIR"]


def test_quem_perdeu_a_mensagem_para_outro_consumidor_nao_marca(conversar) -> None:
    conversa = conversar()
    chegou: list[queue_worker.IngestionOutcome] = []
    conversa.worker._agent_runner = lambda _banco, recebida, *_a: chegou.append(recebida)
    conversa.chega("SAIR", jid=_JID_FORA)

    def perdeu() -> None:
        raise queue_worker.ClaimOwnershipLost("simulada")

    with pytest.raises(queue_worker.ClaimOwnershipLost):
        queue_worker.run_agent_for_message(conversa.banco, chegou[0], perdeu)
    assert conversa.guardado() == _so_guardada()


def test_sair_de_fora_vale_so_na_igreja_que_recebeu(conversar) -> None:
    conversa = conversar()
    assert conversa.chega("oi", jid=_JID_FORA) == []
    assert conversa.chega("SAIR", jid=_JID_FORA, instancia="igreja-b") == []
    with conversa.banco() as sessao:
        saiu = dict(sessao.execute(select(Pessoa.igreja_id, Pessoa.optout)).all())
    assert saiu == {uuid.UUID(_PILOTO): False, uuid.UUID(_OUTRA): True}


@pytest.mark.parametrize(
    "texto",
    [
        "aceito",
        "vou sair mais cedo",
        "quero sair do grupo de jovens",
        "quero falar com uma pessoa",
        "quero morrer",
    ],
)
def test_outra_mensagem_de_fora_continua_so_guardada(conversar, texto: str) -> None:
    conversa = conversar()
    assert conversa.chega(texto, jid=_JID_FORA) == []
    assert conversa.guardado() == _so_guardada()
    assert conversa.recebidas() == [texto]
    assert conversa.reservas() == 0
    assert conversa.http == [] and conversa.prompts == []


def test_sair_de_numero_com_duas_fichas_vai_para_a_lista_de_erro(conversar) -> None:
    """Sem saber de quem é, a fila recusa a mensagem inteira: ninguém é marcado."""
    conversa = conversar()
    ddd, final = _FORA[2:4], _FORA[4:]
    with conversa.banco() as sessao:
        for telefone in (_FORA, f"({ddd}) {final[:5]}-{final[5:]}"):
            sessao.add(Pessoa(igreja_id=_PILOTO, nome="Repetida", telefone=telefone))
        sessao.commit()
    assert conversa.chega("SAIR", jid=_JID_FORA) == []
    with conversa.banco() as sessao:
        assert sessao.scalars(select(Pessoa.optout)).all() == [False, False]
    assert conversa.recebidas() == []
    (recusada,) = conversa.redis.lists[queue_worker.DEAD_LETTER_QUEUE]
    assert json.loads(recusada)["failure"]["error_class"] == "AmbiguousPessoaIdentity"


@pytest.mark.parametrize("caminho", ["agente", "plano pronto"])
def test_erro_inesperado_no_turno_nao_prende_a_fila(
    conversar, monkeypatch, caminho: str
) -> None:
    """Quem isola o turno usa outra conexão e espera a conversa ser solta.

    Com a sessão que falhou ainda aberta, a fila esperaria por ela mesma, e o
    PostgreSQL não vê impasse nisso. O limite de 2 s é só deste teste.
    """
    conversa = conversar()
    assert conversa.chega("oi") == [conversa.termo]
    assert conversa.chega("aceito") == [_OBRIGADO]
    recebidas: list[queue_worker.IngestionOutcome] = []
    conversa.worker._agent_runner = lambda _fabrica, recebida, *_a: recebidas.append(
        recebida
    )
    conversa.chega("me ajuda?")
    event.listen(
        conversa.banco.kw["bind"],
        "begin",
        lambda conexao: conexao.exec_driver_sql("set local lock_timeout = '2s'"),
    )

    def quebrar(*_args) -> None:  # o provedor respondeu sem nenhuma opção
        raise IndexError("simulado")

    def aplicar(sessao) -> None:
        sessao.execute(select(Conversation).with_for_update()).all()
        quebrar()

    if caminho == "agente":
        monkeypatch.setattr(agent_runtime.LLMClient, "complete", quebrar)
        rodar = partial(
            queue_worker.run_agent_for_message, evolution_client=conversa.evolution
        )
    else:
        rodar = partial(
            queue_worker._complete_tier_a_reply_intent,
            provider_message_id=queue_worker._agent_reply_idempotency_key(recebidas[0]),
            runtime_session_factory=conversa.banco,
            uses_dedicated_agent_session=False,
            apply=aplicar,
            ownership_guard=None,
            evolution_client=conversa.evolution,
        )
    with pytest.raises(IndexError):
        rodar(conversa.banco, recebidas[0])

    with conversa.banco() as sessao:
        estados = sessao.scalars(
            select(Message.agent_reply_state)
            .where(Message.agent_reply_state.is_not(None))
            .order_by(Message.criado_em)
        ).all()
    assert estados == ["ia", "ia", "ia_execucao_ambigua"]
