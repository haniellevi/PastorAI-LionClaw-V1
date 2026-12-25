"""Busca no Conhecimento oficial, em PostgreSQL 17 e pelo app inteiro.

Opt-in via ``RLS_TEST_DATABASE_URL`` (guard D5.1 de ``conftest_rls``). As igrejas, as
contas e o ciclo editorial são os de ``test_cap20_u1_pg17_regras``. Dados fictícios.
"""
from __future__ import annotations

import unicodedata
import uuid

import pytest
from sqlalchemy import text

from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_cap07a_responsabilidades_pg17 import USERS
from tests.test_cap20_u1_pg17 import _auth, engine, template  # noqa: F401 - fixtures reutilizadas
from tests.test_cap20_u1_pg17_regras import (  # noqa: F401 - fixtures reutilizadas
    ADMIN,
    MEMBER,
    OTHER_CHURCH,
    PASTOR,
    _step,
    http,
    sector,
)

pytestmark = pytest.mark.rls_integration

SEM_PALAVRA = "Escreva uma palavra para buscar."


def _escrever(http, conteudo, *, quem=ADMIN, publicos=("papel:membro",),  # noqa: F811
              titulo="Título fictício", assunto="Tema fictício") -> tuple[str, str]:
    did, vid = str(uuid.uuid4()), str(uuid.uuid4())
    resposta = http.post("/conhecimento/documentos", headers=_auth(quem), json=dict(
        id=did, versao_id=vid, operacao_id=str(uuid.uuid4()), titulo=titulo, assunto=assunto,
        conteudo=conteudo, origem="Origem fictícia", publicos=list(publicos),
        responsavel_id=str(USERS[quem][0])))
    assert resposta.status_code == 200, resposta.text
    return did, vid


def _liberar(http, did, vid, *, quem=ADMIN, publicos=("papel:membro",), atual=None):  # noqa: F811
    assert _step(http, quem, did, "enviar-revisao", vid) == 200
    assert _step(http, quem, did, "publicar", vid, publicos=list(publicos), vigente_esperada_id=atual) == 200


def _publicar(http, conteudo, *, quem=ADMIN, publicos=("papel:membro",), **rotulos):  # noqa: F811
    did, vid = _escrever(http, conteudo, quem=quem, publicos=publicos, **rotulos)
    _liberar(http, did, vid, quem=quem, publicos=publicos)
    return did, vid


def _reescrever(http, did, anterior, conteudo) -> str:  # noqa: F811
    vid = str(uuid.uuid4())
    assert _step(http, ADMIN, did, "rascunhos", vid, anterior_id=anterior, conteudo=conteudo,
                 origem="Origem fictícia", publicos=["papel:membro"]) == 200
    return vid


def _pedir(http, consulta, quem=MEMBER):  # noqa: F811
    return http.get("/conhecimento/busca", params={"q": consulta}, headers=_auth(quem))


def _buscar(http, consulta, quem=MEMBER) -> list[dict]:  # noqa: F811
    resposta = _pedir(http, consulta, quem)
    assert resposta.status_code == 200, resposta.text
    return resposta.json()


# --------------------------------------------------------------------------
# O que cada um acha
# --------------------------------------------------------------------------
def test_so_aparece_o_publicado_que_a_pessoa_ja_pode_ler(http, sector):  # noqa: F811
    """"Aviso" está em todos; a outra palavra, só naquele documento."""
    mundo = {
        "aberto": _publicar(http, "Aviso aberto"),
        "pastores": _publicar(http, "Aviso pastores", publicos=("papel:pastor",)),
        "vizinha": _publicar(http, "Aviso vizinha", quem=OTHER_CHURCH),
        "rascunho": _escrever(http, "Aviso rascunho"),
        "revisao": _escrever(http, "Aviso revisao"),
        "retirado": _publicar(http, "Aviso retirado"),
        "substituido": _publicar(http, "Aviso substituido"),
    }
    assert _step(http, ADMIN, mundo["revisao"][0], "enviar-revisao", mundo["revisao"][1]) == 200
    assert _step(http, ADMIN, mundo["retirado"][0], "revogar", mundo["retirado"][1]) == 200
    trocado, antigo = mundo["substituido"]
    _liberar(http, trocado, _reescrever(http, trocado, antigo, "Texto fictício"), atual=antigo)
    # O publicado continua no ar enquanto a próxima versão é escrita.
    mundo["proxima"] = (None, _reescrever(http, *mundo["aberto"], "Aviso proxima"))

    # O administrador e o pastor responsável abrem mais que isso pela lista, não pela busca.
    for quem, nomes in {
        MEMBER: {"aberto"}, PASTOR: {"aberto", "pastores"}, ADMIN: {"aberto", "pastores"},
        "lider_celula_a": set(), OTHER_CHURCH: {"vizinha"},
    }.items():
        achados = _buscar(http, "aviso", quem)
        assert sorted(a["versao_id"] for a in achados) == sorted(mundo[n][1] for n in nomes), quem
        assert {a["trecho"] for a in achados} == {f"Aviso {n}" for n in nomes}, quem
        assert {n for n in mundo if _buscar(http, n, quem)} == nomes, quem


def test_o_limite_so_conta_o_que_a_pessoa_pode_ler(http):  # noqa: F811
    """Os fechados são mais novos e passam do limite: não escondem o aberto."""
    aberto = _publicar(http, "Aviso aberto")[1]
    fechados = [_publicar(http, "Aviso fechado", publicos=("papel:pastor",))[1] for _ in range(20)]
    assert [a["versao_id"] for a in _buscar(http, "aviso")] == [aberto]
    assert [a["versao_id"] for a in _buscar(http, "aviso", ADMIN)] == fechados[::-1]


def test_conta_desligada_nao_busca(http, engine):  # noqa: F811
    _publicar(http, "Aviso aberto")
    with engine.begin() as conn:
        conn.execute(text("update app_users set status='revogado' where id=:u"), {"u": USERS[MEMBER][0]})
    assert _pedir(http, "aviso").status_code in {401, 403}


# --------------------------------------------------------------------------
# Como as palavras são comparadas
# --------------------------------------------------------------------------
def _solto(palavra: str) -> str:
    """O acento como um sinal à parte, do jeito que alguns celulares e PDFs gravam."""
    return unicodedata.normalize("NFD", palavra)


@pytest.mark.parametrize("onde", ["conteudo", "titulo", "assunto"])
def test_acento_e_maiuscula_nao_fazem_diferenca(http, onde):  # noqa: F811
    for escrito in ("Noite de ORAÇÃO", "noite de oracao", _solto("Noite de Oração")):
        _publicar(http, **{"conteudo": "Texto fictício", onde: escrito})
    for procurado in ("oração", "ORACAO", _solto("Oração")):
        assert len(_buscar(http, procurado)) == 3, procurado


def test_acha_pelas_palavras_que_importam(http):  # noqa: F811
    _publicar(http, "Inscrições com o líder dos jovens, no 1º domingo, às 19h30.",
              titulo="Batismo nas águas", assunto="Quem é batizado")
    esperado = {
        "batismo domingo": True,  # uma no título, outra no texto
        "batismo sábado": False,  # faltou uma
        "Qual o horário do batismo?": False,
        "Qual é o domingo do batismo?": True,
        "inscrição": True, "batismos": True, "líderes": True, "jovem": True,
        "bati": True, "tismo": False,  # começo da palavra vale; meio, não
        "quem é": True, "para onde": False,  # só palavra vazia: valem todas
        "19h30": True, "1º domingo": True, "1o domingo": True,
        "bat.smo": False, "batis%": True, "batismo\x00domingo": True, "(batismo": True, "\\ 'batismo'": True,
    }
    assert {q: bool(_buscar(http, q)) for q in esperado} == esperado


def test_o_titulo_vem_antes_e_depois_o_mais_novo(http):  # noqa: F811
    no_titulo = _publicar(http, "Texto fictício", titulo="Batismo")[1]
    antigo, novo = (_publicar(http, "Sobre o batismo")[1] for _ in range(2))
    assert [a["versao_id"] for a in _buscar(http, "batismo")] == [no_titulo, novo, antigo]


# --------------------------------------------------------------------------
# O que volta para a tela
# --------------------------------------------------------------------------
def test_o_trecho_e_a_parte_do_texto_onde_a_palavra_esta(http):  # noqa: F811
    frase = "A CONTRIBUIÇÃO é entregue na secretaria, das 9h às 12h."
    vid = _publicar(http, "Começo fictício. " * 40 + f"\n\nSegundo parágrafo.\n{_solto(frase)} "
                    + "Fim fictício. " * 40, titulo="Finanças")[1]
    [achado] = _buscar(http, "contribuicao")
    trecho = achado.pop("trecho")
    assert achado == {"titulo": "Finanças", "versao_id": vid, "secao": "Parágrafo 3", "ordem": 3}
    assert f"Começo fictício. Segundo parágrafo. {frase} Fim fictício." in trecho
    assert trecho[0] == trecho[-1] == "…" and len(trecho) <= 302
    # Só no título: mostra o começo do texto.
    [achado] = _buscar(http, "financas")
    assert (achado["secao"], achado["ordem"]) == ("Parágrafo 1", 1)
    assert achado["trecho"].startswith("Começo fictício. Começo") and achado["trecho"].endswith("Começo…")


def test_texto_curto_volta_inteiro_e_palavra_sem_fim_tem_limite(http):  # noqa: F811
    _publicar(http, "\n\nAviso aberto\ncom duas linhas", titulo="Agenda")
    for consulta, ordem in (("linhas", 2), ("agenda", 1)):
        [achado] = _buscar(http, consulta)
        assert (achado["trecho"], achado["ordem"]) == ("Aviso aberto com duas linhas", ordem)
    _publicar(http, "Oração primeiro.\nAção social depois.")
    assert _buscar(http, "ação")[0]["ordem"] == 2  # o começo da palavra, como na busca
    _publicar(http, "x" * 5000 + " emenda " + "y" * 5000)
    assert _buscar(http, "emenda")[0]["trecho"] == "…emenda…"
    assert len(_buscar(http, "xxx")[0]["trecho"]) <= 302


@pytest.mark.parametrize("consulta", ["", "   ", "?!", "\x00"])
def test_sem_palavra_a_tela_recebe_o_que_fazer(http, consulta):  # noqa: F811
    resposta = _pedir(http, consulta)
    assert (resposta.status_code, resposta.json()["detail"]) == (422, SEM_PALAVRA)


def test_consulta_tem_limite(http):  # noqa: F811
    assert _buscar(http, "a" * 200) == []
    assert _pedir(http, "a" * 201).status_code == 422
    assert http.get("/conhecimento/busca", headers=_auth(MEMBER)).status_code == 422
