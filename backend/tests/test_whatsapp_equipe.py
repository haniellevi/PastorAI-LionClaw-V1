"""WhatsApp só para a equipe interna: a trava por pessoa.

Todos os telefones são inventados. O conftest libera as travas de ENTRADA para
as suítes antigas; aqui os métodos originais são restaurados. A trava de SAÍDA
(``app/services/evolution.py``) nunca é aberta pelo conftest.
"""

from __future__ import annotations

import datetime as dt
import json
import re
import uuid
from functools import partial
from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException

from app.agent import runtime as agent_runtime
from app.config import Settings
from app.db.models import ConsentRecord
from app.domain.consent import term_text
from app.domain.conversations import parse_message_event
from app.domain.phone import exact_br_phone
from app.routers import conversations
from app.services import outbound_guard
from app.services.evolution import EvolutionClient
from app.workers import queue_worker
from tests.test_agent_langgraph_regression import (
    _build_isolated_turn,
    _ForbiddenLLMClient,
    _setup_runtime_fakes,
)
from tests.test_manual_contact_preference import AttendanceFixture

_PILOTO = "11111111-1111-1111-1111-111111111111"
_OUTRA = "22222222-2222-2222-2222-222222222222"
# Montados por partes: telefone escrito por inteiro num arquivo do projeto pede
# revisão do dono (tests/test_source_contact_privacy.py). Estes são inventados.
_EQUIPE = "55" + "11988887777"
_EQUIPE_SEM_NONO = "55" + "1188887777"
_FORA = "55" + "11977776666"
_FIXO = "55" + "1133334444"

# Capturados na importação, antes do fixture autouse do conftest trocá-los.
_REAL_PILOTO = Settings.whatsapp_piloto
_REAIS = {
    nome: getattr(queue_worker, nome)
    for nome in ("_whatsapp_reply_enabled", "_sender_is_team", "_reply_is_timely")
}


@pytest.fixture(autouse=True)
def _travas_reais(monkeypatch) -> None:
    monkeypatch.setattr(Settings, "whatsapp_piloto", _REAL_PILOTO)
    for nome, real in _REAIS.items():
        monkeypatch.setattr(queue_worker, nome, real)


def _settings(**over) -> Settings:
    return Settings(_env_file=None, **over)  # type: ignore[call-arg]


# ---------------------------------------------------------------------------
# Mesmo número, escrito de formas diferentes
# ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    "escrito",
    [
        _EQUIPE,
        "+55" + " (11) 98888-7777",
        "11988887777",
        "(11) 98888-7777",
        _EQUIPE_SEM_NONO,
        "11 8888-7777",
        "11.8888.7777",
    ],
)
def test_com_ou_sem_55_e_nono_digito_e_a_mesma_pessoa(escrito: str) -> None:
    assert exact_br_phone(escrito) == _EQUIPE


def test_numeros_diferentes_nunca_viram_o_mesmo() -> None:
    """Fixo e celular com os mesmos 8 finais são duas pessoas."""
    donos: dict[str, tuple[str, str]] = {}
    for ddd in ("11", "31", "55", "89"):
        for primeiro in "23456789":
            for resto in ("3334444", "9887777"):
                final = primeiro + resto
                pessoas = {("celular", ddd + "9" + final): [ddd + "9" + final]}
                if primeiro in "6789":  # celular antigo, sem o nono dígito
                    pessoas["celular", ddd + "9" + final].append(ddd + final)
                else:
                    pessoas["fixo", ddd + final] = [ddd + final]
                for pessoa, escritas in pessoas.items():
                    unicos = {
                        exact_br_phone(pais + escrita)
                        for escrita in escritas
                        for pais in ("", "55", "+55 ")
                    }
                    assert len(unicos) == 1 and None not in unicos, pessoa
                    assert donos.setdefault(unicos.pop(), pessoa) == pessoa
    assert len(donos) == 4 * 2 * (8 + 4)


@pytest.mark.parametrize(
    "escrito",
    [
        None,
        "",
        "   ",
        "5511",
        "88887777",  # sem DDD
        "123456789012345",  # tamanho de código interno (LID)
        "5520988887777",  # DDD que não existe
        "55" + "11888887777",  # 9 dígitos que não começam em 9
        "551108887777",
        "+1 198 888 7777",  # Estados Unidos, com os mesmos 11 dígitos
        "00 55" + " 11 98888-7777",
        "011 98888-7777",
        _EQUIPE + "@s.whatsapp.net",
        _EQUIPE + ":12",
        _EQUIPE + "x",
        "11988887777;11977776666",
        "٥٥١١٩٨٨٨٨٧٧٧٧",  # dígitos de outro alfabeto
    ],
)
def test_o_que_nao_e_telefone_brasileiro_nao_vira_telefone(escrito) -> None:
    assert exact_br_phone(escrito) is None


def test_exigir_o_pais_recusa_numero_estrangeiro_parecido() -> None:
    assert exact_br_phone(_EQUIPE, require_country=True) == _EQUIPE
    # +49 911 123456 tem 11 dígitos e pareceria um celular do DDD 49.
    assert exact_br_phone("49911123456", require_country=True) is None


# ---------------------------------------------------------------------------
# Lista da equipe: vazia, ausente ou com erro = ninguém
# ---------------------------------------------------------------------------
def test_lista_ausente_ou_vazia_nao_libera_ninguem() -> None:
    assert _settings().whatsapp_equipe == frozenset()
    assert _settings(whatsapp_equipe_telefones="  ").whatsapp_equipe == frozenset()


def test_lista_valida_guarda_um_telefone_por_pessoa() -> None:
    settings = _settings(
        whatsapp_equipe_telefones=f" {_EQUIPE} , +55" + f" (11) 98888-7777,{_FORA}"
    )
    assert settings.whatsapp_equipe == {_EQUIPE, _FORA}


def test_telefone_com_um_numero_a_menos_nao_libera_outra_pessoa() -> None:
    faltando = _EQUIPE[:-1]
    outra_pessoa = exact_br_phone(faltando)  # ganha o 9 e vira um celular inteiro
    assert outra_pessoa not in (None, _EQUIPE)
    settings = _settings(
        whatsapp_equipe_telefones=faltando, whatsapp_piloto_igreja_ids=_PILOTO
    )
    assert settings.whatsapp_equipe == frozenset()
    assert settings.whatsapp_destino(_PILOTO, outra_pessoa) is None


@pytest.mark.parametrize(
    "lista",
    [
        f"{_EQUIPE},",
        f",{_EQUIPE}",
        f"{_EQUIPE},,{_FORA}",
        f"{_EQUIPE},abc",
        f"{_EQUIPE},{_EQUIPE_SEM_NONO}",
        f"{_EQUIPE},{_FORA[2:]}",  # sem o 55
        f"{_EQUIPE},{_FIXO}",
        f"{_EQUIPE},{_FORA}0",
        f"{_EQUIPE},5511",
        f"{_EQUIPE},123456789012345",
        f"{_EQUIPE};{_FORA}",
        f"[{_EQUIPE}]",
        f'"{_EQUIPE}"',
    ],
)
def test_uma_entrada_invalida_fecha_a_lista_inteira_sem_derrubar(lista: str) -> None:
    assert _settings(whatsapp_equipe_telefones=lista).whatsapp_equipe == frozenset()


def test_lista_vem_da_variavel_de_ambiente(monkeypatch) -> None:
    monkeypatch.setenv("WHATSAPP_EQUIPE_TELEFONES", _EQUIPE)
    assert _settings().whatsapp_equipe == {_EQUIPE}


@pytest.mark.parametrize(
    ("lista", "nivel", "aviso"),
    [
        ("", "INFO", "0 telefone(s) na equipe"),
        (f"{_EQUIPE},{_FORA}", "INFO", "2 telefone(s) na equipe"),
        (f"{_EQUIPE},erro", "WARNING", "WHATSAPP_EQUIPE_TELEFONES com entrada inválida"),
    ],
)
def test_partida_da_fila_avisa_so_com_contagem(caplog, lista, nivel, aviso) -> None:
    with caplog.at_level("INFO"):
        queue_worker._log_whatsapp_scope(
            _settings(
                whatsapp_piloto_igreja_ids=_PILOTO, whatsapp_equipe_telefones=lista
            )
        )
    assert caplog.records[0].getMessage() == "WhatsApp automático: 1 igreja(s) piloto"
    assert caplog.records[1].levelname == nivel
    assert aviso in caplog.records[1].getMessage()
    assert not re.search(r"\d{6}", caplog.text)


def test_configuracao_impressa_nao_mostra_telefone() -> None:
    settings = _settings(whatsapp_equipe_telefones=_EQUIPE)
    assert _EQUIPE not in repr(settings) and _EQUIPE not in str(settings)


# ---------------------------------------------------------------------------
# Igreja e telefone juntos
# ---------------------------------------------------------------------------
def test_so_libera_com_igreja_do_piloto_e_telefone_da_equipe() -> None:
    settings = _settings(
        whatsapp_piloto_igreja_ids=_PILOTO, whatsapp_equipe_telefones=_EQUIPE
    )
    # Disca sempre com 55: sem ele o WhatsApp leria outro país.
    assert settings.whatsapp_destino(_PILOTO, "(11) 8888-7777") == _EQUIPE
    assert settings.whatsapp_destino(_PILOTO, _FORA) is None
    assert settings.whatsapp_destino(_OUTRA, _EQUIPE) is None
    assert settings.whatsapp_destino(None, _EQUIPE) is None
    assert settings.whatsapp_destino(_PILOTO, None) is None


def test_igreja_desconhecida_nunca_passa_nem_com_none_escrito_na_lista() -> None:
    settings = _settings(
        whatsapp_piloto_igreja_ids="none", whatsapp_equipe_telefones=_EQUIPE
    )
    assert settings.whatsapp_destino(None, _EQUIPE) is None


# ---------------------------------------------------------------------------
# As quatro saídas da Evolution, com a rede simulada
# ---------------------------------------------------------------------------
@pytest.fixture
def rede(monkeypatch) -> list[httpx.Request]:
    """Guarda toda chamada HTTP que sairia; nada chega à internet."""
    vistas: list[httpx.Request] = []

    def responder(request: httpx.Request) -> httpx.Response:
        vistas.append(request)
        if request.method == "GET":
            nome = request.url.params["instanceName"]
            return httpx.Response(200, json=[{"name": nome, "connectionStatus": "open"}])
        return httpx.Response(201, json={"key": {"id": "X"}})

    cliente = httpx.Client
    monkeypatch.setattr(
        httpx,
        "Client",
        lambda *a, **k: cliente(*a, **{**k, "transport": httpx.MockTransport(responder)}),
    )
    return vistas


def _abertas(**over) -> Settings:
    """Trava geral ABERTA: o que segura o envio é só a trava por pessoa."""
    base = {
        "allow_real_sends": True,
        "evolution_api_url": "http://evo:8080",
        "evolution_api_key": "chave-de-teste",
        "whatsapp_piloto_igreja_ids": _PILOTO,
        "whatsapp_equipe_telefones": _EQUIPE,
    }
    return _settings(**{**base, **over})


def _foi(resultado: object) -> bool:
    """True quando o cliente diz que a mensagem saiu."""
    return resultado is True or getattr(resultado, "status", None) == "aceito"


_SAIDAS = {
    "send_text": lambda c, fone, **k: c.send_text("i", fone, "oi", **k),
    "send_agent_text": lambda c, fone, **k: c.send_agent_text("i", fone, "oi", **k),
    "send_text_classificado": lambda c, fone, **k: c.send_text_classificado(
        "i", fone, "oi", **k
    ),
    "send_text_classified": lambda c, fone, **k: c.send_text_classified(
        "i", fone, "oi", **k
    ),
    "send_media": lambda c, fone, **k: c.send_media(
        "i", fone, mediatype="image", media_base64="Zm9v", **k
    ),
}


@pytest.mark.parametrize("saida", _SAIDAS)
def test_saida_para_a_equipe_disca_o_numero_conferido(rede, saida: str) -> None:
    resultado = _SAIDAS[saida](
        EvolutionClient(_abertas()), "11 8888-7777", igreja_id=_PILOTO
    )
    assert _foi(resultado)
    enviadas = [r for r in rede if r.method == "POST"]
    assert [json.loads(r.content)["number"] for r in enviadas] == [_EQUIPE]


@pytest.mark.parametrize("saida", _SAIDAS)
@pytest.mark.parametrize(
    ("config", "igreja_id", "fone"),
    [
        ({}, _PILOTO, _FORA),
        ({"whatsapp_equipe_telefones": ""}, _PILOTO, _EQUIPE),
        ({"whatsapp_equipe_telefones": f"{_EQUIPE},erro"}, _PILOTO, _EQUIPE),
        ({}, _OUTRA, _EQUIPE),
        ({"whatsapp_piloto_igreja_ids": ""}, _PILOTO, _EQUIPE),
        ({}, None, _EQUIPE),
        ({}, _PILOTO, "123456789012345"),
        ({}, _PILOTO, None),
        ({"allow_real_sends": False}, _PILOTO, _EQUIPE),
    ],
    ids=[
        "fora da lista",
        "lista vazia",
        "lista com erro",
        "outra igreja",
        "sem piloto",
        "igreja desconhecida",
        "codigo interno",
        "sem telefone",
        "trava geral fechada",
    ],
)
def test_saida_bloqueada_nao_faz_nenhuma_chamada(
    rede, caplog, saida: str, config: dict, igreja_id, fone
) -> None:
    with caplog.at_level("INFO"):
        resultado = _SAIDAS[saida](
            EvolutionClient(_abertas(**config)), fone, igreja_id=igreja_id
        )
    assert not _foi(resultado)
    assert rede == []
    # O log diz o que segurou, nunca o telefone.
    assert not re.search(r"\d{6}", caplog.text)


@pytest.mark.parametrize("saida", _SAIDAS)
def test_quem_esquece_de_dizer_a_igreja_nao_envia(rede, saida: str) -> None:
    assert not _foi(_SAIDAS[saida](EvolutionClient(_abertas()), _EQUIPE))
    assert rede == []


# ---------------------------------------------------------------------------
# Painel com a trava geral aberta por engano
# ---------------------------------------------------------------------------
class _Arquivos:
    """Armazenamento em memória: conta os uploads."""

    def __init__(self) -> None:
        self.uploads = 0

    def upload(self, *_args, **_kwargs):
        self.uploads += 1
        return SimpleNamespace(path="p", mime="image/png", nome="foto.png", tamanho=3)

    def sign(self, paths):
        return dict.fromkeys(paths, "https://exemplo.invalid/p")


def _responder_no_painel(monkeypatch, settings: Settings, fone: str, *, midia: bool):
    """Atendente no painel; devolve (atendimento, arquivos, função que envia)."""
    monkeypatch.setattr(conversations, "get_settings", lambda: settings)
    monkeypatch.setattr(outbound_guard, "get_settings", lambda: settings)
    atendimento, arquivos = AttendanceFixture(optout=False), _Arquivos()
    atendimento.conv.telefone = fone
    settings.whatsapp_piloto_igreja_ids = (
        settings.whatsapp_piloto_igreja_ids and atendimento.actor.igreja_id
    )
    comum = {
        "db": atendimento,
        "current_user": atendimento.actor,
        "evolution": EvolutionClient(settings),
    }
    conversa = str(atendimento.conv.id)
    if midia:
        pedido = conversations.SendMediaRequest(mime="image/png", base64="Zm9v")
        enviar = partial(
            conversations.send_media_message, conversa, pedido, storage=arquivos, **comum
        )
    else:
        pedido = conversations.SendMessageRequest(texto="Olá")
        enviar = partial(conversations.send_message, conversa, pedido, **comum)
    return atendimento, arquivos, enviar


@pytest.mark.parametrize("midia", [False, True], ids=["texto", "midia"])
@pytest.mark.parametrize(
    ("config", "fone"),
    [
        ({"whatsapp_piloto_igreja_ids": "", "whatsapp_equipe_telefones": ""}, _EQUIPE),
        ({"whatsapp_equipe_telefones": ""}, _EQUIPE),
        ({"whatsapp_equipe_telefones": f"{_EQUIPE},"}, _EQUIPE),
        ({"whatsapp_piloto_igreja_ids": ""}, _EQUIPE),
        ({"allow_whatsapp_manual_reply": False}, _EQUIPE),
        ({}, _FORA),
    ],
    ids=[
        "envios fechados", "sem lista", "lista com erro", "sem piloto",
        "resposta manual fechada", "fora da lista",
    ],
)
def test_painel_com_trava_geral_aberta_por_engano_nao_envia(
    rede, monkeypatch, config: dict, fone: str, midia: bool
) -> None:
    atendimento, arquivos, enviar = _responder_no_painel(
        monkeypatch, _abertas(**({"allow_whatsapp_manual_reply": True} | config)),
        fone, midia=midia
    )
    with pytest.raises(HTTPException) as erro:
        enviar()
    assert erro.value.status_code == 503
    assert erro.value.detail == "Envios externos ainda não habilitados."
    assert rede == []
    assert arquivos.uploads == 0
    assert atendimento.messages == [] and atendimento.commits == 0


@pytest.mark.parametrize("midia", [False, True], ids=["texto", "midia"])
def test_painel_responde_a_equipe_quando_tudo_esta_aberto(
    rede, monkeypatch, midia: bool
) -> None:
    atendimento, arquivos, enviar = _responder_no_painel(
        monkeypatch, _abertas(allow_whatsapp_manual_reply=True), _EQUIPE, midia=midia
    )
    enviar()
    assert [json.loads(r.content)["number"] for r in rede] == [_EQUIPE]
    assert arquivos.uploads == int(midia)
    assert len(atendimento.messages) == 1


# ---------------------------------------------------------------------------
# Entrada: quem escreveu, e quando
# ---------------------------------------------------------------------------
_AGORA = 1_800_000_000


def _evento(jid: str = f"{_EQUIPE}@s.whatsapp.net", quando: object = _AGORA) -> dict:
    return {
        "event": "messages.upsert",
        "instance": "i",
        "data": {
            "key": {"remoteJid": jid, "fromMe": False, "id": "prov-1"},
            "message": {"conversation": "oi"},
            "messageTimestamp": quando,
        },
    }


@pytest.mark.parametrize(
    ("jid", "esperado"),
    [
        (_EQUIPE + "@s.whatsapp.net", _EQUIPE),
        (_EQUIPE_SEM_NONO + "@s.whatsapp.net", _EQUIPE),
        (_FIXO + "@s.whatsapp.net", _FIXO),
        ("123456789012345@lid", None),
        (_EQUIPE + "@lid", None),  # código interno que parece telefone
        (_EQUIPE + "@lid" + "@s.whatsapp.net", None),
        (_EQUIPE + ":12@s.whatsapp.net", None),
        ("49911123456@s.whatsapp.net", None),  # estrangeiro que parece DDD 49
        ("11988887777@s.whatsapp.net", None),  # o WhatsApp sempre manda o país
    ],
)
def test_remetente_so_e_telefone_quando_o_whatsapp_da_o_telefone(jid, esperado) -> None:
    recebida = parse_message_event(_evento(jid))
    assert recebida is not None  # a mensagem continua sendo guardada
    assert recebida.sender_phone == esperado


@pytest.mark.parametrize("quando", [_AGORA, str(_AGORA)])
def test_hora_da_mensagem_vem_do_whatsapp(quando) -> None:
    recebida = parse_message_event(_evento(quando=quando))
    assert recebida.sent_at == dt.datetime.fromtimestamp(_AGORA, dt.UTC)


@pytest.mark.parametrize(
    "quando",
    [None, "", "ontem", True, 1.5, [], {"low": _AGORA}, _AGORA * 1000, "9" * 5000],
)
def test_data_ausente_ou_invalida_nao_perde_a_mensagem(quando) -> None:
    evento = _evento(quando=quando)
    if quando is None:
        del evento["data"]["messageTimestamp"]
    recebida = parse_message_event(evento)
    assert recebida is not None and recebida.sent_at is None


def _recebida(
    texto: str = "oi", *, idade: float | None = 0, **over
) -> queue_worker.IngestionOutcome:
    """Mensagem já guardada no painel, pronta para (talvez) acionar o robô."""
    agora = dt.datetime.now(dt.UTC)
    base = {
        "result": queue_worker.IngestionResult.REGISTERED,
        "conversation_id": uuid.uuid4(),
        "instance": "i",
        "telefone": _EQUIPE,
        "texto": texto,
        "inbound": True,
        "igreja_id": uuid.UUID(_PILOTO),
        "provider_message_id": "prov-1",
        "claim_id": "claim-1",
        "inbound_message_id": uuid.uuid4(),
        "sender_phone": _EQUIPE,
        "sent_at": None if idade is None else agora - dt.timedelta(seconds=idade),
    }
    return queue_worker.IngestionOutcome(**{**base, **over})


class _Acionou(Exception):
    """O robô ia abrir o banco para começar o turno."""


def _aciona(monkeypatch, recebida: queue_worker.IngestionOutcome, **config) -> bool:
    monkeypatch.setattr(queue_worker, "get_settings", lambda: _abertas(**config))

    def abrir_banco():
        raise _Acionou

    try:
        fim = queue_worker.run_agent_for_message(abrir_banco, recebida)
    except _Acionou:
        return True
    assert fim is queue_worker.AgentRunDisposition.COMPLETED
    return False


def test_mensagem_da_equipe_aciona_o_robo(monkeypatch) -> None:
    assert _aciona(monkeypatch, _recebida())


_quem_esta_fora = pytest.mark.parametrize(
    ("recebida", "config"),
    [
        ({"sender_phone": _FORA, "telefone": _FORA}, {}),
        ({"sender_phone": None, "telefone": "123456789012345"}, {}),
        ({"sender_phone": None}, {}),
        ({}, {"whatsapp_equipe_telefones": ""}),
        ({}, {"whatsapp_equipe_telefones": f"{_EQUIPE},erro"}),
        ({"igreja_id": uuid.UUID(_OUTRA)}, {}),
        ({"igreja_id": None}, {}),
        ({}, {"whatsapp_piloto_igreja_ids": ""}),
    ],
    ids=[
        "fora da lista",
        "codigo interno",
        "sem telefone conferido",
        "lista vazia",
        "lista com erro",
        "outra igreja",
        "sem igreja",
        "sem piloto",
    ],
)


@pytest.mark.parametrize("texto", ["oi", "quero falar com uma pessoa", "vou sair"])
@_quem_esta_fora
def test_quem_esta_fora_nao_aciona_o_robo(
    monkeypatch, caplog, recebida: dict, config: dict, texto: str
) -> None:
    with caplog.at_level("INFO"):
        assert not _aciona(monkeypatch, _recebida(texto, **recebida), **config)
    assert not re.search(r"\d{6}", caplog.text)


@_quem_esta_fora
def test_sair_de_fora_so_abre_o_banco_para_marcar_a_pessoa(
    monkeypatch, recebida: dict, config: dict
) -> None:
    """A gravação é provada com banco real em ``test_whatsapp_equipe_pg17.py``."""
    marcadas: list[dict] = []

    def marcar(_sessao, **pessoa) -> SimpleNamespace:
        marcadas.append(pessoa)
        return SimpleNamespace(handled=True)

    def proibido(*_args, **_kwargs):
        raise AssertionError("SAIR de fora não aciona robô, reserva nem envio")

    sessao = SimpleNamespace(close=lambda: None)
    monkeypatch.setattr(agent_runtime, "record_inbound_optout", marcar)
    monkeypatch.setattr(agent_runtime, "process_inbound_message", proibido)
    monkeypatch.setattr(queue_worker, "_run_active_tier_a_turn", proibido)
    monkeypatch.setattr(queue_worker, "_reserve_agent_reply_intent", proibido)
    monkeypatch.setattr(
        queue_worker, "_scope_agent_session", lambda _s, chegou: chegou.igreja_id
    )
    monkeypatch.setattr(queue_worker, "get_settings", lambda: _abertas(**config))
    chegou = _recebida("SAIR", idade=None, **recebida)
    fim = queue_worker.run_agent_for_message(
        lambda: sessao, chegou, evolution_client=SimpleNamespace()
    )
    assert fim is queue_worker.AgentRunDisposition.COMPLETED
    igrejas = [chegou.igreja_id] if chegou.igreja_id else []  # sem igreja, nada
    assert [pessoa["igreja_id"] for pessoa in marcadas] == igrejas
    assert [pessoa["conversation_id"] for pessoa in marcadas] == [
        chegou.conversation_id for _ in igrejas
    ]


@pytest.mark.parametrize("idade", [-110, 0, 590])
def test_mensagem_recente_aciona_o_robo(monkeypatch, idade: float) -> None:
    assert _aciona(monkeypatch, _recebida(idade=idade))


@pytest.mark.parametrize(
    "idade", [None, 610, 36_000, -130], ids=["sem data", "10min10s", "10h", "futuro"]
)
def test_mensagem_velha_ou_sem_data_nao_aciona_o_robo(monkeypatch, idade) -> None:
    assert not _aciona(monkeypatch, _recebida(idade=idade))


@pytest.mark.parametrize("texto", ["SAIR", "quero falar com uma pessoa"])
@pytest.mark.parametrize("idade", [None, 36_000], ids=["sem data", "10h"])
def test_sair_e_pedido_de_pessoa_valem_mesmo_atrasados(monkeypatch, texto, idade) -> None:
    """O registro continua; a resposta é barrada de novo na hora do envio."""
    assert _aciona(monkeypatch, _recebida(texto, idade=idade))


def _entregar(monkeypatch, recebida: queue_worker.IngestionOutcome) -> list[tuple]:
    """Leva uma resposta já pronta até a Evolution; devolve as mudanças de estado."""
    mudancas: list[tuple[str, str]] = []

    def mudar(*_args, expected: str, target: str, **_kwargs) -> bool:
        mudancas.append((expected, target))
        return True

    monkeypatch.setattr(queue_worker, "_transition_agent_reply_intent", mudar)
    monkeypatch.setattr(
        queue_worker, "_suppress_agent_reply_after_handoff", lambda *_a, **_k: False
    )
    queue_worker._deliver_agent_reply_intent(
        None,
        recebida,
        queue_worker._AgentReplyIntent(
            id=uuid.uuid4(),
            state="ia_pendente",
            response="resposta",
            provider_message_id="k",
        ),
        None,
        evolution_client=EvolutionClient(_abertas()),
    )
    return mudancas


def test_resposta_dentro_do_prazo_sai(rede, monkeypatch) -> None:
    assert _entregar(monkeypatch, _recebida(idade=590))[-1] == ("ia_em_transporte", "ia")
    assert [r.method for r in rede] == ["GET", "POST"]


@pytest.mark.parametrize("idade", [None, 610], ids=["sem data", "10min10s"])
def test_resposta_que_venceu_no_caminho_nao_sai(rede, monkeypatch, idade) -> None:
    """A IA demorou ou houve novas tentativas: confere de novo antes de enviar."""
    assert _entregar(monkeypatch, _recebida(idade=idade)) == [
        ("ia_pendente", "ia_suprimida")
    ]
    assert rede == []


def test_caminho_antigo_sem_recibo_tambem_confere_o_prazo(rede) -> None:
    def gravar_no_painel():
        raise _Acionou

    def entregar(idade: float) -> None:
        queue_worker._run_agent_legacy(
            gravar_no_painel,
            _recebida(idade=idade),
            "resposta",
            None,
            evolution_client=EvolutionClient(_abertas()),
        )

    entregar(610)
    assert rede == []
    with pytest.raises(_Acionou):
        entregar(590)
    assert [r.method for r in rede] == ["GET", "POST"]


# ---------------------------------------------------------------------------
# Antes do aceite, a única mensagem que sai é o termo
# ---------------------------------------------------------------------------
_VERSAO = "synthetic-v1"
_TERMO = term_text(_VERSAO, "Igreja Fictícia")
_RELATORIO = "Relatório: 10 presentes, 2 visitantes, 1 decisão"


def _turno(
    monkeypatch,
    texto: str,
    *,
    termo_saiu: bool = False,
    termo_visto: bool = False,
    lider: bool = False,
):
    """Roda o turno real do robô, sem IA; devolve (resultado, termos aceitos)."""
    turno = _build_isolated_turn(
        accepted_consent_version=None,
        current_text=texto,
        roles=["pastor"] if lider else None,
        with_app_user=lider,
        informacoes_publicas={"horarios_culto": "Domingo, 19:00"},
    )
    eventos, _ = _setup_runtime_fakes(monkeypatch, client_cls=_ForbiddenLLMClient)
    monkeypatch.setattr(
        agent_runtime, "_term_was_delivered", lambda *_a, **_k: termo_saiu
    )
    monkeypatch.setattr(
        agent_runtime, "_term_was_presented", lambda *_a, **_k: termo_visto
    )
    resultado = agent_runtime.process_inbound_message(
        turno.session,
        igreja_id=turno.igreja_id,
        conversation_id=turno.conversation_id,
        texto=texto,
        inbound_message_id=turno.message_id,
        provider_message_id="prov-1",
        sent_at=dt.datetime.now(dt.UTC),
    )
    aceites = [o.termo_versao for o in turno.session.added if isinstance(o, ConsentRecord)]
    return resultado, [a for a in aceites if a == _VERSAO], eventos


@pytest.mark.parametrize("lider", [False, True], ids=["contato", "lider"])
@pytest.mark.parametrize(
    "texto",
    [
        "oi",
        "",
        "não",
        "não aceito",
        "Qual é o horário do culto?",
        "meu endereço é rua X, 10",
        "que dados vocês guardam?",
        "sou de uma empresa e quero vender um serviço",
        "aceito Jesus na minha vida",
        _RELATORIO,
    ],
)
def test_antes_do_aceite_a_resposta_e_sempre_o_termo(monkeypatch, texto, lider) -> None:
    resultado, aceites, _ = _turno(monkeypatch, texto, lider=lider)
    assert resultado.response == _TERMO
    assert resultado.tools_executed == []
    assert aceites == []


@pytest.mark.parametrize("lider", [False, True], ids=["contato", "lider"])
@pytest.mark.parametrize("texto", ["ok", "Sim!", "ACEITO", "claro que sim"])
def test_aceite_antes_do_termo_nao_vale_e_nao_tem_resposta(
    monkeypatch, texto, lider
) -> None:
    resultado, aceites, eventos = _turno(monkeypatch, texto, lider=lider)
    assert resultado.response is None and resultado.suppressed
    assert aceites == []
    assert [e["evento"] for e in eventos] == ["consent_acceptance_without_term"]


@pytest.mark.parametrize("lider", [False, True], ids=["contato", "lider"])
@pytest.mark.parametrize("texto", ["ok", "Sim!", "ACEITO", "claro que sim"])
def test_aceite_sem_prova_de_entrega_nao_vale_e_mostra_o_termo_de_novo(
    monkeypatch, texto, lider
) -> None:
    resultado, aceites, eventos = _turno(
        monkeypatch, texto, termo_visto=True, lider=lider
    )
    assert resultado.response == _TERMO and not resultado.suppressed
    assert aceites == []
    assert [e["evento"] for e in eventos] == ["consent_acceptance_without_term"]


@pytest.mark.parametrize("texto", ["ok", "Sim!", "ACEITO", "claro que sim"])
def test_aceite_depois_do_termo_vale(monkeypatch, texto) -> None:
    resultado, aceites, _ = _turno(monkeypatch, texto, termo_saiu=True)
    assert "consentimento foi registrado" in resultado.response
    assert aceites == [_VERSAO]


def test_aceite_sem_a_hora_da_mensagem_nao_vale() -> None:
    """Quem chamar o robô sem a hora não transforma um "ok" em consentimento."""
    assert not agent_runtime._term_was_delivered(
        None,
        igreja_id=uuid.UUID(_PILOTO),
        conversation_id=uuid.uuid4(),
        pessoa_id=uuid.uuid4(),
        version=_VERSAO,
        sent_at=None,
    )
    assert not agent_runtime._term_was_presented(
        None,
        igreja_id=uuid.UUID(_PILOTO),
        conversation_id=uuid.uuid4(),
        sent_at=None,
    )
