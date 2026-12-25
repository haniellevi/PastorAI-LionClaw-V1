"""Tests for consent/opt-out rules (delta-040/US-32) and report parsing (US-24)."""

from __future__ import annotations

import time

import pytest

from app.domain import consent
from app.domain.report import looks_like_report, parse_cell_report


# ---- consent term (delta-040) ---------------------------------------------
def test_baseline_fields_need_no_term() -> None:
    assert consent.requires_term(["nome", "telefone"]) is False
    assert consent.requires_term(["nome", "endereco"]) is True


def test_needs_reaccept_when_no_term_or_outdated() -> None:
    assert consent.needs_reaccept(None, "v1") is True
    assert consent.needs_reaccept("v1", "v1") is False
    # delta-040: bumping the version forces a re-accept.
    assert consent.needs_reaccept("v1", "v2") is True


def test_can_collect_beyond_baseline_requires_current_term() -> None:
    assert consent.can_collect_beyond_baseline(accepted_version="v1", current_version="v1")
    assert not consent.can_collect_beyond_baseline(accepted_version=None, current_version="v1")


def test_is_term_text_reconhece_so_o_termo_inteiro_da_versao() -> None:
    termo = consent.term_text("v2", "Igreja Fictícia")
    assert consent.is_term_text(termo, "v2")
    assert consent.is_term_text(consent.term_text("v2"), "v2")
    assert not consent.is_term_text(termo, "v1")
    assert not consent.is_term_text(f"Olá! {termo}", "v2")
    assert not consent.is_term_text(f"{termo} Certo?", "v2")
    assert not consent.is_term_text("Você vem domingo?", "v2")
    assert not consent.is_term_text(None, "v2")


def test_is_acceptance_detects_affirmatives() -> None:
    assert consent.is_acceptance("Aceito")
    assert consent.is_acceptance("sim, concordo")
    assert not consent.is_acceptance("não quero")
    assert not consent.is_acceptance("")


@pytest.mark.parametrize(
    "reply",
    [
        "sim, mas não quero",
        "SIM! Mas não quero aceitar.",
        "aceito, porém não agora",
        "sim, não quero receber mensagens",
        "sim, mas preciso pensar",
        "sim, quero sair da lista",
    ],
)
def test_is_acceptance_rejects_qualified_or_conflicting_replies(reply: str) -> None:
    assert not consent.is_acceptance(reply)


@pytest.mark.parametrize(
    "reply",
    ["sim", "Aceito!", "SIM, CONCORDO.", "De acordo.", "Pode sim!"],
)
def test_is_acceptance_keeps_clear_affirmatives(reply: str) -> None:
    assert consent.is_acceptance(reply)


@pytest.mark.parametrize(
    "reply",
    ["eu aceito", "sim aceito", "ok, aceito", "CLARO QUE SIM!"],
)
def test_is_acceptance_allows_short_unambiguous_replies(reply: str) -> None:
    assert consent.is_acceptance(reply)


@pytest.mark.parametrize(
    "reply",
    [
        "eu aceito, mas não agora",
        "sim aceito, porém tenho dúvidas",
        "ok, aceito, MAS não quero",
        "claro que sim, NÃO",
    ],
)
def test_is_acceptance_rejects_qualified_replies_even_with_known_phrase(reply: str) -> None:
    assert not consent.is_acceptance(reply)


@pytest.mark.parametrize(
    "reply",
    [
        "Aceito?", "ok??", "Sim, aceito?!", "aceito？", "ok ❓", "ok 👎", "👎🏽 sim", "Aceito ❌", "🚫 ok",
        # O celular acrescenta caracteres invisíveis (\ufe0f, \u200d) a alguns símbolos.
        "ok 🙅🏽\u200d♀\ufe0f", "ok ✖\ufe0f", "ok ❎", "ok ⛔", "ok 🛑", "ok ✋🏽", "ok ✗", "ok ✘", "ok 🖕",
    ],
)
def test_is_acceptance_rejects_questions_and_refusal_signs(reply: str) -> None:
    assert not consent.is_acceptance(reply)


@pytest.mark.parametrize(
    "reply",
    ["Aceito", "ok...", "ok 👍", "👍🏽 sim", "Aceito! 🙏", "Aceito ❤\ufe0f", "Sim ✔\ufe0f"],
)
def test_is_acceptance_keeps_dots_and_friendly_emojis(reply: str) -> None:
    assert consent.is_acceptance(reply)


# ---- opt-out (US-32 / RNF-06) ---------------------------------------------
def test_optout_request_detection() -> None:
    assert consent.is_optout_request("quero SAIR da lista")
    assert consent.is_optout_request("parar de receber mensagens")
    assert consent.is_optout_request("não quero mais receber")
    assert consent.is_optout_request("não quero receber mais mensagens")
    assert consent.is_optout_request("não desejo mais receber mensagens")
    assert consent.is_optout_request("remova meu número da lista de transmissão")
    assert consent.is_optout_request("descadastrar por favor")
    assert consent.is_optout_request("opt-out")
    assert consent.is_optout_request("não me envie mais nada")
    assert not consent.is_optout_request("quero saber mais sobre a célula")


def test_generic_verbs_without_communication_context_are_not_optout() -> None:
    assert not consent.is_optout_request("preciso cancelar a reunião")
    assert not consent.is_optout_request("pode remover esse membro?")
    assert not consent.is_optout_request("quero sair da célula")
    assert not consent.is_optout_request("vamos parar no endereço combinado")
    assert not consent.is_optout_request("não quero receber visitas")
    assert not consent.is_optout_request("não me envie o endereço")
    assert not consent.is_optout_request("não desejo receber uma ligação")


def test_terminal_sair_token_is_an_explicit_optout_without_broadening_phrases() -> None:
    assert consent.is_optout_request(" SAÍR! ")
    assert consent.is_optout_request("sair...")
    assert not consent.is_optout_request("quero sair da célula")
    assert not consent.is_optout_request("sair das mensagens")


@pytest.mark.parametrize("frase", ["não quero mais receber", "não me envie mais"])
def test_espacos_repetidos_valem_como_um_so(frase: str) -> None:
    assert consent.is_optout_request(frase.replace(" ", " \t ") + " \n\n .")


@pytest.mark.parametrize("quebra", ["\n", "\r\n", " \n\n\t\n "])
def test_linhas_diferentes_nao_viram_uma_frase_so(quebra: str) -> None:
    assert not consent.is_optout_request(f"Não{quebra}Quero receber mensagens")


@pytest.mark.parametrize(
    "texto",
    [
        "quero sair\nda lista",
        "pare\nde me enviar\n\nmensagens",
        "cancelar o\nenvio de\navisos",
        "remova meu número\nda lista de\ntransmissão",
        "opt\nout",
        "não quero mais receber\n\n!",
        "não quero mais\nreceber\nmensagens",
        "não desejo receber\nmais\navisos",
        "não me envie\nmais\nnada",
        "não me envie mais\n\n",
        "\n\nSAIR\n\n!",
    ],
)
def test_pedido_em_mais_de_uma_linha_continua_valendo(texto: str) -> None:
    assert consent.is_optout_request(texto)


@pytest.mark.parametrize("espaco", [" ", "\n"])
@pytest.mark.parametrize("frase", ["não quero mais receber", "não me envie mais"])
def test_texto_muito_longo_e_lido_rapido(frase: str, espaco: str) -> None:
    inicio = time.process_time()
    assert not consent.is_optout_request(frase + espaco * 65_536 + "x")
    assert time.process_time() - inicio < 2


# ---- report parsing (US-24 / delta-041) -----------------------------------
def test_looks_like_report() -> None:
    assert looks_like_report("relatório: 10 presentes, 2 visitantes")
    assert not looks_like_report("bom dia, tudo bem?")
    assert not looks_like_report(None)


def test_parse_cell_report_extracts_counts() -> None:
    report = parse_cell_report(
        "Relatório de hoje: 12 presentes, 3 visitantes, 2 decisões, oferta R$ 50,00"
    )
    assert report.presentes == 12
    assert report.visitantes == 3
    assert report.decisoes == 2
    assert report.oferta == 50.0
    assert report.has_decisions is True


def test_parse_cell_report_without_decisions() -> None:
    report = parse_cell_report("tivemos 8 presentes e 1 visitante")
    assert report.presentes == 8
    assert report.visitantes == 1
    assert report.has_decisions is False
    assert report.is_empty is False
