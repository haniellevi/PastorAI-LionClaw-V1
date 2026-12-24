"""CAP58c E5: a regra única de registro, pura e sem I/O. Dados fictícios.

``avaliar_escrita`` é o que o GET publica em ``escrita`` e o que o POST cumpre.
As expectativas são escritas à mão a partir do contrato (§2.2, §3.1 e §3.2) e
das decisões D1-B1 e D4-R1, sem reaproveitar constantes do módulo sob teste.
"""
from __future__ import annotations

from dataclasses import replace
from datetime import datetime, timezone
from uuid import UUID

import pytest

from app.domain.enviar_detalhe import (
    AtorDetalhe,
    DecisaoRegistrada,
    PessoaDetalhe,
    avaliar_escrita,
    decisao_vigente,
    motivo_canonico,
    opcao_pedida,
)

PESSOA = PessoaDetalhe(
    id=UUID(int=1), nome="Pessoa fictícia", arquivada=False, csim=False, apto_lider=False,
)
INDICADA = replace(PESSOA, apto_lider=True)
PASTOR = AtorDetalhe(pessoa_id=UUID(int=2), autor_de_solicitacao=False)


def _decisao(ordem: int = 1, **extra) -> DecisaoRegistrada:
    base = DecisaoRegistrada(
        id=UUID(int=100 + ordem), ordem=ordem, decisao="nao_apto", origem="avaliacao",
        motivo="Registro fictício", autor_id=UUID(int=3), autor_nome=None,
        criada_em=datetime(2026, 12, 1, tzinfo=timezone.utc),
        versao_regras="enviar-sem-criterios-v0", retifica_avaliacao_id=None,
    )
    return replace(base, **extra)


NAO_APTO = _decisao(1)
CONFIRMACAO = _decisao(2, decisao="apto", origem="legado")


def _habilitada(*opcoes: str) -> dict:
    return {"estado": "habilitada", "motivo": None, "opcoes": list(opcoes)}


def _fechada(motivo: str) -> dict:
    return {"estado": "fechada", "motivo": motivo, "opcoes": []}


# --- O que o servidor oferece -------------------------------------------------


@pytest.mark.parametrize(
    ("pessoa", "vigente", "opcoes"),
    [
        # Sem indicação administrativa só cabe o registro negativo (D1-B1).
        (PESSOA, None, ["nao_apto"]),
        (PESSOA, NAO_APTO, ["nao_apto"]),
        (PESSOA, CONFIRMACAO, ["nao_apto"]),
        # Com indicação: confirmar enquanto não houver "não apto" vigente.
        (INDICADA, None, ["nao_apto", "reconhecer_legado"]),
        (INDICADA, CONFIRMACAO, ["nao_apto", "reconhecer_legado"]),
        # Depois de um "não apto", só a correção ligada a ele (D4-R1).
        (INDICADA, NAO_APTO, ["nao_apto", "retificar_para_confirmacao"]),
    ],
)
def test_opcoes_seguem_a_indicacao_e_a_decisao_vigente(pessoa, vigente, opcoes):
    assert avaliar_escrita(pessoa, PASTOR, vigente) == _habilitada(*opcoes)


@pytest.mark.parametrize(
    ("ator", "motivo"),
    [
        (AtorDetalhe(pessoa_id=None, autor_de_solicitacao=False), "sem_vinculo_pessoa"),
        (AtorDetalhe(pessoa_id=PESSOA.id, autor_de_solicitacao=False), "autoavaliacao"),
        (AtorDetalhe(pessoa_id=UUID(int=2), autor_de_solicitacao=True),
         "autor_de_solicitacao_pendente"),
        # Avaliar a si mesmo é o motivo mais forte quando os dois valem.
        (AtorDetalhe(pessoa_id=PESSOA.id, autor_de_solicitacao=True), "autoavaliacao"),
    ],
)
def test_falta_de_autoridade_fecha_o_registro(ator, motivo):
    for vigente in (None, NAO_APTO, CONFIRMACAO):
        assert avaliar_escrita(INDICADA, ator, vigente) == _fechada(motivo)


@pytest.mark.parametrize(
    ("estado", "motivo"),
    [
        ({"arquivada": True}, "pessoa_arquivada"),
        ({"csim": True}, "pessoa_csim"),
        ({"arquivada": True, "csim": True}, "pessoa_arquivada"),
    ],
)
def test_pessoa_arquivada_ou_csim_fecha_para_qualquer_ator(estado, motivo):
    pessoa = replace(INDICADA, **estado)
    for ator in (
        PASTOR,
        AtorDetalhe(pessoa_id=None, autor_de_solicitacao=False),
        AtorDetalhe(pessoa_id=pessoa.id, autor_de_solicitacao=False),
        AtorDetalhe(pessoa_id=UUID(int=2), autor_de_solicitacao=True),
    ):
        assert avaliar_escrita(pessoa, ator, None) == _fechada(motivo)


def test_opcoes_nao_compartilham_lista_mutavel():
    primeira = avaliar_escrita(PESSOA, PASTOR, None)
    primeira["opcoes"].clear()
    assert avaliar_escrita(PESSOA, PASTOR, None) == _habilitada("nao_apto")


# --- Qual decisão vale --------------------------------------------------------


def test_vigente_e_a_maior_ordem_e_nao_a_data_nem_o_identificador():
    antiga = _decisao(7, criada_em=datetime(2026, 12, 9, tzinfo=timezone.utc))
    nova = _decisao(8, id=UUID(int=1), criada_em=datetime(2026, 12, 1, tzinfo=timezone.utc))
    assert decisao_vigente([antiga, nova]) is nova
    assert decisao_vigente([nova, antiga]) is nova
    assert decisao_vigente([]) is None


# --- A que opção um pedido corresponde ----------------------------------------


@pytest.mark.parametrize(
    ("decisao", "origem", "retifica", "vigente", "opcao"),
    [
        ("nao_apto", "avaliacao", None, None, "nao_apto"),
        ("nao_apto", "avaliacao", None, NAO_APTO, "nao_apto"),
        ("nao_apto", "avaliacao", NAO_APTO.id, CONFIRMACAO, "nao_apto"),
        ("apto", "legado", None, None, "reconhecer_legado"),
        ("apto", "legado", None, CONFIRMACAO, "reconhecer_legado"),
        ("apto", "legado", CONFIRMACAO.id, CONFIRMACAO, "reconhecer_legado"),
        ("apto", "legado", NAO_APTO.id, NAO_APTO, "retificar_para_confirmacao"),
        # Depois de um "não apto", confirmar exige apontar exatamente para ele.
        ("apto", "legado", None, NAO_APTO, None),
        ("apto", "legado", UUID(int=999), NAO_APTO, None),
        # Pares fora do contrato: "apto" livre e "não apto" com origem legado.
        ("apto", "avaliacao", None, None, None),
        ("apto", "avaliacao", None, CONFIRMACAO, None),
        ("nao_apto", "legado", None, None, None),
        ("nao_apto", "legado", None, CONFIRMACAO, None),
    ],
)
def test_pedido_corresponde_a_uma_opcao_ou_a_nenhuma(decisao, origem, retifica, vigente, opcao):
    assert opcao_pedida(decisao, origem, retifica, vigente) == opcao


# --- Motivo -------------------------------------------------------------------


@pytest.mark.parametrize(
    ("digitado", "guardado"),
    [
        ("Registro fictício", "Registro fictício"),
        ("  Registro fictício \n", "Registro fictício"),
        ("\ufeff\u00a0Registro\u2003\u0085", "Registro"),
        ("primeira linha\nsegunda linha", "primeira linha\nsegunda linha"),
        (" " + "á" * 300 + " ", "á" * 300),
        ("\U0001F600" * 300, "\U0001F600" * 300),
    ],
)
def test_motivo_e_guardado_sem_espaco_nas_pontas(digitado, guardado):
    assert motivo_canonico(digitado) == guardado


@pytest.mark.parametrize("vazio", ["", "   ", "\n\t", "\u200a\u3000", "\ufeff"])
def test_motivo_vazio_e_recusado(vazio):
    with pytest.raises(ValueError, match="^Informe o motivo da decisão$"):
        motivo_canonico(vazio)


def test_motivo_longo_e_recusado():
    with pytest.raises(ValueError, match="^O motivo pode ter até 300 caracteres$"):
        motivo_canonico("x" * 301)


@pytest.mark.parametrize("invisivel", ["\x00", "a\x00b", "emoji cortado \ud83d", "\udc00"])
def test_motivo_que_o_banco_nao_guarda_e_recusado_sem_repetir_o_texto(invisivel):
    with pytest.raises(ValueError) as erro:
        motivo_canonico("segredo fictício " + invisivel)
    assert str(erro.value) == (
        "O texto tem um caractere invisível que não pode ser salvo. "
        "Cole de novo sem formatação."
    )
    # O UnicodeEncodeError original carrega o texto inteiro; não pode vir junto.
    assert erro.value.__context__ is None
