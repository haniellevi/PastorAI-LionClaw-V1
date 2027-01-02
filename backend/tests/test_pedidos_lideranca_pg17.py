"""Pedidos do líder para abrir célula e nomear líder, em PostgreSQL 17 e pelo app inteiro.

Opt-in via ``RLS_TEST_DATABASE_URL`` (guard D5.1 de ``conftest_rls``). Banco, app e encontros
determinísticos são os de ``test_salvar_ao_mesmo_tempo_pg17``; igreja e pessoas, as de
``test_ensaio_pedidos_celula_pg17``. A chave da função só abre dentro do teste. Dados fictícios.
"""
from __future__ import annotations

import time
import uuid
from collections.abc import Callable

import psycopg2
import pytest
from fastapi.testclient import TestClient
from sqlalchemy.exc import DBAPIError

from app.config import get_settings
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_cap07a_responsabilidades_pg17 import _apply
from tests.test_cap20_u1_pg17 import engine, template  # noqa: F401 - fixtures reutilizadas
from tests.test_ensaio_pedidos_celula_pg17 import _cenario, _ficha, _membros
from tests.test_salvar_ao_mesmo_tempo_pg17 import (  # noqa: F401 - fixtures reutilizadas
    _conta,
    _encontros,
    _executar,
    _status,
    http,
)

pytestmark = pytest.mark.rls_integration

ROTA = "/enviar/pedidos-lideranca"
ABERTURA = {"nome": "Célula Nova Fictícia", "bairro": "Bairro Fictício", "cobertura": "Cobertura Fictícia"}
MOTIVO = "Falta conversar com a família. Peça de novo em março."
RECUSA = "20261228_165000_pedidos_lideranca_recusa.sql"


@pytest.fixture()
def painel(http, monkeypatch) -> TestClient:  # noqa: F811
    monkeypatch.setattr(get_settings(), "celulas_pedidos_lideranca_enabled", True)
    return http


# --------------------------------------------------------------------------
# Pedidos e leituras
# --------------------------------------------------------------------------
def _pedido(painel, quem, pessoa, celula=None) -> str:
    """Um pedido aberto: nomear a pessoa para ``celula`` ou, sem ela, abrir uma célula."""
    corpo = {"id": str(uuid.uuid4()), "pessoa_id": str(pessoa),
             **({"celula_id": str(celula)} if celula else ABERTURA)}
    resposta = painel.post(ROTA, json=corpo, headers=quem["headers"])
    assert resposta.status_code == 201, resposta.text
    return corpo["id"]


def _aprovar(painel, quem, pedido) -> Callable:
    return lambda: painel.post(f"{ROTA}/{pedido}/aprovar", headers=quem["headers"])


def _recusar(painel, quem, pedido, motivo=MOTIVO) -> Callable:
    return lambda: painel.post(f"{ROTA}/{pedido}/recusar", json={"motivo": motivo}, headers=quem["headers"])


def _pendentes(painel, quem) -> list[str]:
    resposta = painel.get(ROTA, headers=quem["headers"])
    assert resposta.status_code == 200, resposta.text
    return [pedido["id"] for pedido in resposta.json()]


def _meus(painel, quem, **pagina) -> dict:
    resposta = painel.get(f"{ROTA}/meus", params=pagina, headers=quem["headers"])
    assert resposta.status_code == 200, resposta.text
    return resposta.json()


def _com_conversa(engine, cena, nome, celula=None) -> dict:  # noqa: F811
    """Alguém com acesso ao painel e em conversa com a Lia; membro de ``celula``, se houver."""
    alguem = _conta(engine, cena.igreja, "membro", pessoa=_ficha(engine, cena.igreja, nome))
    _executar(engine, "insert into conversations(igreja_id, pessoa_id, telefone, estado, assumido_por) "
              "select igreja_id, id, telefone, 'humano', :u from pessoas where id = :p",
              u=cena.lia["id"], p=alguem["pessoa"])
    if celula:
        _executar(engine, "insert into celula_membro(igreja_id, celula_id, pessoa_id, papel) "
                  "values (:i, :c, :p, 'membro')", i=cena.igreja, c=celula, p=alguem["pessoa"])
        _executar(engine, "update pessoas set celula_id = :c where id = :p", c=celula, p=alguem["pessoa"])
    return alguem


def _lidera(painel, quem) -> list[uuid.UUID]:
    resposta = painel.get("/cells/me/leading", headers=quem["headers"])
    return [uuid.UUID(celula["id"]) for celula in resposta.json()]


def _celula_da_ficha(engine, quem) -> uuid.UUID | None:  # noqa: F811
    return _executar(engine, "select celula_id from pessoas where id = :p", p=quem["pessoa"])[0][0]


def _saidas(engine, cena) -> list[tuple]:  # noqa: F811
    """O que ficou registrado sobre quem saiu de célula, do mais antigo ao mais novo."""
    return [tuple(linha) for linha in _executar(
        engine, "select pessoa_id, celula_origem_id, celula_destino_id, acao, actor_id, motivo "
        "from celula_membro_evento where igreja_id = :i order by created_at", i=cena.igreja)]


DECIDIDAS = ("celulas", "celula_membro", "celula_membro_evento", "pessoas", "user_roles")


def _retrato(engine, tabelas=(*DECIDIDAS, "pedidos_lideranca")) -> list:  # noqa: F811
    """Tudo o que uma decisão pode mudar."""
    return [_executar(engine, f"select t::text from {tabela} t order by 1") for tabela in tabelas]


# --------------------------------------------------------------------------
# Quem passa a liderar deixa de ser membro
# --------------------------------------------------------------------------
@pytest.mark.parametrize("nomear", [True, False], ids=["nomear", "abrir"])
def test_membro_da_celula_do_lider_sai_da_lista_e_passa_a_liderar(engine, painel, nomear):  # noqa: F811
    cena = _cenario(engine)
    pedido = _pedido(painel, cena.lia, cena.nina["pessoa"], cena.celula if nomear else None)

    aprovado = _aprovar(painel, cena.paulo, pedido)()
    assert aprovado.status_code == 200, aprovado.text
    liderada = uuid.UUID(aprovado.json()["celula_id"])
    assert (liderada == cena.celula) is nomear
    assert _lidera(painel, cena.nina) == [liderada]
    assert _membros(painel, cena, cena.celula) == {cena.ana, cena.beto}
    assert _membros(painel, cena, liderada) == ({cena.ana, cena.beto} if nomear else set())
    assert _celula_da_ficha(engine, cena.nina) is None
    saida = (cena.nina["pessoa"], cena.celula, None, "removido", cena.paulo["pessoa"],
             "Passou a liderar uma célula.")
    assert _saidas(engine, cena) == [saida]

    # Clicar em Aprovar de novo devolve o mesmo resultado e não registra outra saída.
    assert _aprovar(painel, cena.paulo, pedido)().json() == aprovado.json()
    assert _saidas(engine, cena) == [saida]


def test_membro_de_outra_celula_sai_da_celula_em_que_estava(engine, painel):  # noqa: F811
    cena = _cenario(engine)
    davi = _com_conversa(engine, cena, "Davi Fictício", cena.outra)
    pedido = _pedido(painel, cena.lia, davi["pessoa"], cena.celula)

    assert _status(_aprovar(painel, cena.paulo, pedido)()) == [(200, "")]
    assert _lidera(painel, davi) == [cena.celula]
    assert _membros(painel, cena, cena.outra) == set()
    assert _celula_da_ficha(engine, davi) is None
    assert [(saida[0], saida[1]) for saida in _saidas(engine, cena)] == [(davi["pessoa"], cena.outra)]


def test_quem_nao_e_membro_passa_a_liderar_sem_registro_de_saida(engine, painel):  # noqa: F811
    cena = _cenario(engine)
    davi = _com_conversa(engine, cena, "Davi Fictício")
    pedido = _pedido(painel, cena.lia, davi["pessoa"], cena.celula)

    assert _status(_aprovar(painel, cena.paulo, pedido)()) == [(200, "")]
    assert _lidera(painel, davi) == [cena.celula]
    assert _saidas(engine, cena) == []


@pytest.mark.parametrize("nomear", [True, False], ids=["nomear", "abrir"])
def test_aprovacao_que_nao_vale_deixa_a_pessoa_na_celula(engine, painel, nomear):  # noqa: F811
    """O Reencontro só é conferido na aprovação. Sem ele, nada muda e o pedido segue esperando."""
    cena = _cenario(engine)
    pedido = _pedido(painel, cena.lia, cena.nina["pessoa"], cena.celula if nomear else None)
    _executar(engine, "update pessoas set apto_lider = false where id = :p", p=cena.nina["pessoa"])
    antes = _retrato(engine)

    recusa = _aprovar(painel, cena.paulo, pedido)()
    assert (recusa.status_code, "Reencontro" in recusa.json()["detail"]) == (422, True)
    assert _retrato(engine) == antes

    _executar(engine, "update pessoas set apto_lider = true where id = :p", p=cena.nina["pessoa"])
    assert _status(_aprovar(painel, cena.paulo, pedido)()) == [(200, "")]


@pytest.mark.parametrize("acao", ["remover", "transferir", "incluir"])
@pytest.mark.parametrize("na_outra", [False, True], ids=["na_mesma_celula", "em_outra_celula"])
def test_aprovar_enquanto_a_central_mexe_na_mesma_pessoa(engine, painel, acao, na_outra):  # noqa: F811
    """Vale um de cada vez, sem erro e sem ninguém liderar sendo membro.

    De outra célula, a transferência é justamente para a célula que a pessoa vai liderar.
    """
    def preparar(aprova_primeiro: bool):
        cena = _cenario(engine)
        onde, destino = (cena.outra, cena.celula) if na_outra else (cena.celula, cena.outra)
        davi = _com_conversa(engine, cena, "Davi Fictício", None if acao == "incluir" else onde)
        caminho, corpo = f"/cells/{onde}/membros", {"pessoaId": str(davi["pessoa"])}
        if acao != "incluir":
            caminho += f"/{acao}"
        if acao == "transferir":
            corpo["celula_destino_id"] = str(destino)
        pedido = _pedido(painel, cena.lia, davi["pessoa"], cena.celula)
        chamadas = [_aprovar(painel, cena.paulo, pedido),
                    lambda: painel.post(caminho, json=corpo, headers=cena.rute["headers"])]
        return (*(chamadas if aprova_primeiro else reversed(chamadas)), cena, davi, pedido)

    for aprova_primeiro in (True, False):
        for um, dois, cena, davi, pedido in _encontros(engine, lambda p=aprova_primeiro: preparar(p)):
            aprovacao, central = (um, dois) if aprova_primeiro else (dois, um)
            aceitas = [resposta.is_success for resposta in (aprovacao, central)]
            assert any(aceitas) and {um.status_code, dois.status_code} <= {200, 201, 409}, _status(um, dois)
            if not aceitas[0]:  # a Central mexeu no meio: é só aprovar de novo
                assert aprovacao.json() == {"detail": "Outra alteração está em andamento. Tente novamente."}
                assert _status(_aprovar(painel, cena.paulo, pedido)()) == [(200, "")]
            assert _lidera(painel, davi) == [cena.celula]
            assert _celula_da_ficha(engine, davi) is None
            assert davi["pessoa"] not in (_membros(painel, cena, cena.celula) | _membros(painel, cena, cena.outra))


# --------------------------------------------------------------------------
# Quem pediu acompanha o resultado
# --------------------------------------------------------------------------
def test_lider_acompanha_os_proprios_pedidos(engine, painel):  # noqa: F811
    cena = _cenario(engine)
    abrir = _pedido(painel, cena.lia, cena.nina["pessoa"])
    nomear = _pedido(painel, cena.lia, cena.ana, cena.celula)

    lista = _meus(painel, cena.lia)
    assert {campo: lista[campo] for campo in ("page", "pageSize", "total")} == {
        "page": 1, "pageSize": 20, "total": 2}
    datas = [item.pop("criada_em") for item in lista["items"]]
    assert datas == sorted(datas, reverse=True)
    esperando = {"situacao": "aguardando", "decidida_em": None, "motivo_recusa": None}
    assert lista["items"] == [
        {"id": nomear, "pessoa_id": str(cena.ana), "candidato": "Ana Fictícia",
         "celula_id": str(cena.celula), "celula_nome": "Célula da Lia",
         "nome": None, "bairro": None, "cobertura": None, **esperando},
        {"id": abrir, "pessoa_id": str(cena.nina["pessoa"]), "candidato": "Nina Fictícia",
         "celula_id": None, "celula_nome": None, **ABERTURA, **esperando}]

    # A decisão aparece no pedido certo. Nina saiu da célula da Lia e a ficha ficou fora do escopo.
    assert _status(_aprovar(painel, cena.paulo, abrir)()) == [(200, "")]
    na_espera, aprovado = _meus(painel, cena.lia)["items"]
    assert (na_espera["id"], na_espera["situacao"], na_espera["decidida_em"]) == (nomear, "aguardando", None)
    assert (aprovado["id"], aprovado["situacao"], aprovado["candidato"], aprovado["pessoa_id"]) == (
        abrir, "aprovada", "Ficha indisponível", None)
    assert aprovado["decidida_em"] >= aprovado["criada_em"]


def test_cada_um_so_ve_os_proprios_pedidos(engine, painel):  # noqa: F811
    cena, vizinha = _cenario(engine), _cenario(engine)
    pedidos = {quem["id"]: _pedido(painel, quem, pessoa) for quem, pessoa in (
        (cena.lia, cena.ana), (cena.otto, cena.otto["pessoa"]), (cena.paulo, cena.beto),
        (vizinha.lia, vizinha.ana))}

    for quem in (cena.lia, cena.otto, cena.paulo, vizinha.lia):
        lista = _meus(painel, quem)
        assert (lista["total"], [item["id"] for item in lista["items"]]) == (1, [pedidos[quem["id"]]])
    for quem in (cena.rute, cena.nina, vizinha.otto):  # quem não pediu nada
        assert _meus(painel, quem) == {"items": [], "page": 1, "pageSize": 20, "total": 0}


def test_nomeacao_exige_a_mesma_visibilidade_de_celulas_e_alvo_ativo(engine, painel):  # noqa: F811
    cena, vizinha = _cenario(engine), _cenario(engine)
    headers = cena.lia["headers"]
    lista = painel.get("/cells", headers=headers)
    assert lista.status_code == 200
    assert [celula["id"] for celula in lista.json()["items"]] == [str(cena.celula)]
    assert painel.get(f"/cells/{cena.outra}", headers=headers).status_code == 404

    resposta_ausente = {"detail": "Célula ativa não encontrada."}
    for alvo in (cena.outra, vizinha.celula, uuid.uuid4()):
        resposta = painel.post(ROTA, headers=headers, json={
            "id": str(uuid.uuid4()), "pessoa_id": str(cena.ana), "celula_id": str(alvo),
        })
        assert (resposta.status_code, resposta.json()) == (404, resposta_ausente)
    assert _meus(painel, cena.lia)["total"] == 0
    _pedido(painel, cena.lia, cena.ana, cena.celula)
    _pedido(painel, cena.paulo, cena.ana, cena.outra)
    _pedido(painel, cena.rute, cena.ana, cena.outra)

    _executar(engine, "insert into user_roles (igreja_id, user_id, papel) values (:i, :u, 'lider_g12')",
              i=cena.igreja, u=cena.lia["id"])
    assert painel.get(f"/cells/{cena.outra}", headers=headers).status_code == 200
    _pedido(painel, cena.lia, cena.ana, cena.outra)

    _executar(engine, "update celulas set ativo = false where id = :c", c=cena.outra)
    assert painel.get(f"/cells/{cena.outra}", headers=headers).status_code == 200
    resposta = painel.post(ROTA, headers=headers, json={
        "id": str(uuid.uuid4()), "pessoa_id": str(cena.ana), "celula_id": str(cena.outra),
    })
    assert (resposta.status_code, resposta.json()) == (404, resposta_ausente)


def test_pendente_antigo_preserva_decisao_sem_revelar_celula_fora_do_escopo(engine, painel):  # noqa: F811
    cena, vizinha = _cenario(engine), _cenario(engine)
    pedido = uuid.uuid4()
    _executar(engine, "insert into pedidos_lideranca "
              "(igreja_id, id, autor_id, pessoa_id, celula_id, lider_anterior_id) "
              "values (:i, :s, :u, :p, :c, :l)",
              i=cena.igreja, s=pedido, u=cena.lia["id"], p=cena.ana, c=cena.outra, l=cena.otto["pessoa"])
    [pendente] = _meus(painel, cena.lia)["items"]
    assert pendente == {
        "id": str(pedido), "pessoa_id": str(cena.ana), "candidato": "Ana Fictícia",
        "celula_id": str(uuid.UUID(int=0)), "celula_nome": None, "nome": None, "bairro": None, "cobertura": None,
        "situacao": "aguardando", "criada_em": pendente["criada_em"],
        "decidida_em": None, "motivo_recusa": None,
    }
    assert painel.get(ROTA, headers=cena.lia["headers"]).status_code == 403
    assert _meus(painel, vizinha.lia)["items"] == []
    assert _pendentes(painel, vizinha.paulo) == []
    [fila] = painel.get(ROTA, headers=cena.paulo["headers"]).json()
    assert (fila["id"], fila["celula_id"], fila["celula_nome"]) == (
        str(pedido), str(cena.outra), "Célula do Otto")
    assert _recusar(painel, cena.paulo, pedido)().status_code == 200
    [decidido] = _meus(painel, cena.lia)["items"]
    assert decidido == {**pendente, "situacao": "rejeitada", "motivo_recusa": MOTIVO,
                        "decidida_em": decidido["decidida_em"]}
    assert decidido["decidida_em"] >= pendente["criada_em"]


def test_quem_deixou_de_liderar_ainda_ve_o_resultado(engine, painel):  # noqa: F811
    """Nomear outra pessoa para a própria célula tira de quem pediu o papel de líder."""
    cena = _cenario(engine)
    pedido = _pedido(painel, cena.lia, cena.nina["pessoa"], cena.celula)
    assert _status(_aprovar(painel, cena.paulo, pedido)()) == [(200, "")]

    assert _lidera(painel, cena.lia) == []
    assert painel.get(f"{ROTA}/capacidade", headers=cena.lia["headers"]).status_code == 403
    _executar(engine, "update celulas set nome = 'Nome novo da célula' where id = :c", c=cena.celula)
    assert painel.get(f"/cells/{cena.celula}", headers=cena.lia["headers"]).status_code == 404
    [visto] = _meus(painel, cena.lia)["items"]
    assert (visto["id"], visto["situacao"]) == (pedido, "aprovada")
    assert (visto["celula_id"], visto["celula_nome"]) == (str(uuid.UUID(int=0)), None)


@pytest.mark.parametrize("papel", ["membro", "operador", "lider_consol"])
def test_historico_respeita_contatos_depois_da_troca_de_papel(engine, painel, papel):  # noqa: F811
    cena = _cenario(engine)
    if papel != "membro":
        _executar(engine, "insert into user_roles (igreja_id, user_id, papel) values (:i, :u, :r)",
                  i=cena.igreja, u=cena.lia["id"], r=papel)
    _executar(engine, "insert into conversations(igreja_id, pessoa_id, telefone, estado, assumido_por) "
              "select igreja_id, id, telefone, 'humano', :u from pessoas where id = :p",
              u=cena.lia["id"], p=cena.ana)

    headers = cena.lia["headers"]
    abrir = _pedido(painel, cena.lia, cena.ana)
    nina = cena.nina["pessoa"]
    nomear = _pedido(painel, cena.lia, nina, cena.celula)
    antes = {item["id"]: item for item in _meus(painel, cena.lia)["items"]}
    assert (antes[abrir]["candidato"], antes[nomear]["candidato"]) == ("Ana Fictícia", "Nina Fictícia")
    assert _recusar(painel, cena.rute, abrir)().status_code == 200
    assert _aprovar(painel, cena.paulo, nomear)().status_code == 200
    assert _executar(engine, "select papel::text from user_roles where user_id = :u",
                     u=cena.lia["id"]) == [(papel,)]
    assert painel.get(ROTA, headers=headers).status_code == 403
    assert painel.get(f"{ROTA}/capacidade", headers=headers).status_code == 403

    _executar(engine, "update pessoas set nome = 'Ana Renomeada' where id = :p", p=cena.ana)
    _executar(engine, "update pessoas set nome = 'Nina Renomeada' where id = :p", p=nina)
    depois = {item["id"]: item for item in _meus(painel, cena.lia)["items"]}
    assert set(depois) == {abrir, nomear}
    assert {campo: depois[abrir][campo] for campo in ABERTURA} == ABERTURA
    assert (depois[abrir]["situacao"], depois[abrir]["motivo_recusa"]) == ("rejeitada", MOTIVO)
    assert (depois[nomear]["situacao"], depois[nomear]["motivo_recusa"]) == ("aprovada", None)
    assert (depois[nomear]["celula_id"], depois[nomear]["celula_nome"]) == (str(uuid.UUID(int=0)), None)

    for pedido, pessoa, nome, visivel in (
        (abrir, cena.ana, "Ana Renomeada", papel in {"operador", "lider_consol"}),
        (nomear, nina, "Nina Renomeada", papel == "lider_consol"),
    ):
        ficha = painel.get(f"/contacts/{pessoa}", headers=headers)
        item = depois[pedido]
        assert ficha.status_code == (200 if visivel else 404)
        assert (item["candidato"], item["pessoa_id"]) == (
            (nome, str(pessoa)) if visivel else ("Ficha indisponível", None))
        assert item["criada_em"] == antes[pedido]["criada_em"]
        assert item["decidida_em"] >= item["criada_em"]

    assert painel.delete(f"/team/{cena.lia['id']}", headers=cena.rute["headers"]).status_code == 200
    assert painel.get(f"{ROTA}/meus", headers=headers).status_code == 403


def test_lista_do_lider_vem_em_paginas_sem_repetir_nem_pular(engine, painel):  # noqa: F811
    cena = _cenario(engine)
    pedidos = [_pedido(painel, cena.lia, cena.ana) for _ in range(3)]
    # Mesmo instante nos três: a ordem entre eles ainda precisa ser sempre a mesma.
    with engine.begin() as conn:
        conn.exec_driver_sql("alter table pedidos_lideranca disable trigger pedidos_lideranca_historico")
        conn.exec_driver_sql("update pedidos_lideranca set criada_em = '2026-12-01T12:00:00Z'")
        conn.exec_driver_sql("alter table pedidos_lideranca enable trigger pedidos_lideranca_historico")
    paginas = [_meus(painel, cena.lia, page=n, pageSize=2) for n in (1, 2, 3)]
    assert [(p["page"], p["pageSize"], p["total"], len(p["items"])) for p in paginas] == [
        (1, 2, 3, 2), (2, 2, 3, 1), (3, 2, 3, 0)]
    vistos = [item["id"] for pagina in paginas for item in pagina["items"]]
    assert vistos == sorted(pedidos, reverse=True)


def test_lider_so_pede_por_quem_ele_ve_em_contatos(engine, painel):  # noqa: F811
    """A lista mostra o nome de quem foi indicado; indicar pelo código não pode revelar ninguém."""
    cena = _cenario(engine)
    zeca = _ficha(engine, cena.igreja, "Zeca Fictício")
    corpo = {"id": str(uuid.uuid4()), "pessoa_id": str(zeca), **ABERTURA}

    recusa = painel.post(ROTA, json=corpo, headers=cena.lia["headers"])
    assert (recusa.status_code, recusa.json()) == (404, {"detail": "Ficha ativa não encontrada."})
    assert _meus(painel, cena.lia)["total"] == 0
    _executar(engine, "insert into conversations(igreja_id, pessoa_id, telefone, estado, assumido_por) "
              "select igreja_id, id, telefone, 'humano', :u from pessoas where id = :p",
              u=cena.lia["id"], p=zeca)
    assert painel.post(ROTA, json=corpo, headers=cena.lia["headers"]).status_code == 201
    # A Central vê todos em Contatos e pede por qualquer um.
    for quem in (cena.paulo, cena.rute):
        _pedido(painel, quem, zeca)


def test_lista_do_lider_fecha_com_a_chave_e_sem_a_tabela(engine, painel, monkeypatch):  # noqa: F811
    cena = _cenario(engine)
    fechada = {"detail": "Pedidos de liderança indisponíveis no momento."}
    _executar(engine, "alter table pedidos_lideranca rename to pedidos_ausentes")
    resposta = painel.get(f"{ROTA}/meus", headers=cena.lia["headers"])
    assert (resposta.status_code, resposta.json()) == (503, fechada)
    monkeypatch.setattr(get_settings(), "celulas_pedidos_lideranca_enabled", False)
    resposta = painel.get(f"{ROTA}/meus", headers=cena.lia["headers"])
    assert (resposta.status_code, resposta.json()) == (404, fechada)


# --------------------------------------------------------------------------
# A Central recusa com motivo
# --------------------------------------------------------------------------
@pytest.mark.parametrize("nomear", [True, False], ids=["nomear", "abrir"])
def test_recusa_chega_com_o_motivo_a_quem_pediu_e_nao_muda_mais_nada(engine, painel, nomear):  # noqa: F811
    cena = _cenario(engine)
    pedido = _pedido(painel, cena.lia, cena.nina["pessoa"], cena.celula if nomear else None)
    outro = _pedido(painel, cena.lia, cena.ana)
    antes = _retrato(engine, DECIDIDAS)

    recusa = _recusar(painel, cena.paulo, pedido, f"  {MOTIVO}\n")()
    assert (recusa.status_code, recusa.json()) == (200, {"id": pedido, "celula_id": None}), recusa.text
    assert _retrato(engine, DECIDIDAS) == antes
    assert _pendentes(painel, cena.rute) == [outro]
    na_espera, recusado = _meus(painel, cena.lia)["items"]
    assert (na_espera["id"], na_espera["situacao"], na_espera["motivo_recusa"]) == (outro, "aguardando", None)
    assert (recusado["id"], recusado["situacao"], recusado["motivo_recusa"]) == (pedido, "rejeitada", MOTIVO)
    assert recusado["decidida_em"] >= recusado["criada_em"]
    assert _executar(engine, "select decisor_id from pedidos_lideranca where id = :p", p=pedido) == [
        (cena.paulo["id"],)]


def test_recusa_tem_a_mesma_permissao_da_aprovacao(engine, painel, monkeypatch):  # noqa: F811
    cena, vizinha = _cenario(engine), _cenario(engine)
    da_lia = _pedido(painel, cena.lia, cena.ana)
    do_paulo = _pedido(painel, cena.paulo, cena.ana)
    sobre_o_paulo = _pedido(painel, cena.rute, cena.paulo["pessoa"])
    antes = _retrato(engine)

    def respostas(quem, pedido) -> list:
        decisoes = [decidir(painel, quem, pedido)() for decidir in (_aprovar, _recusar)]
        return [(decisao.status_code, decisao.json()) for decisao in decisoes]

    for quem, pedido, status, texto in (
        *((quem, da_lia, 403, "Ação restrita à Central de Células")
          for quem in (cena.lia, cena.otto, cena.nina)),
        *((cena.paulo, pedido, 403, "Outro integrante da Central precisa decidir este pedido.")
          for pedido in (do_paulo, sobre_o_paulo)),
        (vizinha.paulo, da_lia, 404, "Solicitação não encontrada."),
        (cena.paulo, uuid.uuid4(), 404, "Solicitação não encontrada."),
    ):
        assert respostas(quem, pedido) == [(status, {"detail": texto})] * 2
    monkeypatch.setattr(get_settings(), "celulas_pedidos_lideranca_enabled", False)
    assert respostas(cena.paulo, da_lia) == [
        (404, {"detail": "Pedidos de liderança indisponíveis no momento."})] * 2
    assert _retrato(engine) == antes


def test_recusa_sem_motivo_valido_nao_vale(engine, painel):  # noqa: F811
    cena = _cenario(engine)
    pedido = _pedido(painel, cena.lia, cena.ana)
    for corpo in ({}, {"motivo": None}, {"motivo": " \n "}, {"motivo": "x" * 2001}, {"motivo": ["Fictício"]},
                  {"motivo": "Fictício", "resultado_id": str(cena.celula)}, "Fictício"):
        resposta = painel.post(f"{ROTA}/{pedido}/recusar", json=corpo, headers=cena.paulo["headers"])
        assert (resposta.status_code, resposta.json()) == (
            422, {"detail": "Escreva o motivo da recusa, com até 2.000 letras."})
    assert _pendentes(painel, cena.paulo) == [pedido]

    assert _status(_recusar(painel, cena.paulo, pedido, "ã" * 2000)()) == [(200, "")]
    assert _meus(painel, cena.lia)["items"][0]["motivo_recusa"] == "ã" * 2000


def test_pedido_decidido_nao_muda_de_decisao(engine, painel):  # noqa: F811
    cena = _cenario(engine)
    recusado, aprovado = (_pedido(painel, cena.lia, pessoa)
                          for pessoa in (cena.ana, cena.nina["pessoa"]))
    recusa, aprovacao = _recusar(painel, cena.paulo, recusado)(), _aprovar(painel, cena.paulo, aprovado)()
    assert _status(recusa, aprovacao) == [(200, ""), (200, "")]
    antes = _retrato(engine)

    # Clicar de novo, na mesma tela ou em outra, devolve o mesmo resultado.
    assert _recusar(painel, cena.rute, recusado)().json() == recusa.json()
    assert _aprovar(painel, cena.rute, aprovado)().json() == aprovacao.json()
    ja_recusado, ja_aprovado = ((409, {"detail": f"Este pedido já foi {como}."})
                                for como in ("recusado", "aprovado"))
    for chamada, esperado in (
        (_recusar(painel, cena.rute, recusado, "Outro motivo fictício."), ja_recusado),
        (_aprovar(painel, cena.rute, recusado), ja_recusado),
        (_recusar(painel, cena.rute, aprovado), ja_aprovado),
    ):
        resposta = chamada()
        assert (resposta.status_code, resposta.json()) == esperado
    assert _retrato(engine) == antes


@pytest.mark.parametrize("mudou", [
    "update celulas set lider_id = null where id = :celula",
    "update celulas set ativo = false where id = :celula",
    "update pessoas set arquivada_em = now() where id = :ana",
    "delete from pessoas where id = :ana",
], ids=["sem_lider", "celula_fechada", "ficha_arquivada", "ficha_apagada"])
def test_pedido_que_nao_pode_mais_ser_aprovado_ainda_pode_ser_recusado(engine, painel, mudou):  # noqa: F811
    cena = _cenario(engine)
    pedido = _pedido(painel, cena.lia, cena.ana, cena.celula)
    escolhas = {"celula": cena.celula, "ana": cena.ana}
    _executar(engine, mudou, **{nome: valor for nome, valor in escolhas.items() if f":{nome}" in mudou})
    antes = _retrato(engine)

    assert _aprovar(painel, cena.paulo, pedido)().status_code in {404, 409}
    assert _retrato(engine) == antes
    assert _status(_recusar(painel, cena.paulo, pedido)()) == [(200, "")]
    assert _pendentes(painel, cena.paulo) == []
    [visto] = _meus(painel, cena.lia)["items"]
    ficha = painel.get(f"/contacts/{cena.ana}", headers=cena.lia["headers"])
    assert ficha.status_code == (200 if "arquivada_em" in mudou else 404)
    assert (visto["situacao"], visto["candidato"], visto["pessoa_id"]) == (
        ("rejeitada", "Ana Fictícia", str(cena.ana)) if ficha.status_code == 200
        else ("rejeitada", "Ficha indisponível", None))


def test_aprovar_e_recusar_ao_mesmo_tempo_vale_uma_decisao(engine, painel):  # noqa: F811
    def preparar(aprova_primeiro: bool):
        cena = _cenario(engine)
        pedido = _pedido(painel, cena.lia, cena.nina["pessoa"], cena.celula)
        chamadas = [_aprovar(painel, cena.paulo, pedido), _recusar(painel, cena.rute, pedido)]
        return (*(chamadas if aprova_primeiro else reversed(chamadas)), cena)

    for aprova_primeiro in (True, False):
        for um, dois, cena in _encontros(engine, lambda p=aprova_primeiro: preparar(p)):
            aprovacao, recusa = (um, dois) if aprova_primeiro else (dois, um)
            assert sorted((um.status_code, dois.status_code)) == [200, 409], _status(um, dois)
            aprovado = aprovacao.status_code == 200
            assert _lidera(painel, cena.nina) == ([cena.celula] if aprovado else [])
            [visto] = _meus(painel, cena.lia)["items"]
            assert (visto["situacao"], visto["motivo_recusa"]) == (
                ("aprovada", None) if aprovado else ("rejeitada", MOTIVO))
            # Quem chegou depois sabe o que valeu, ou é avisado de que alguém está mexendo.
            assert (recusa if aprovado else aprovacao).json()["detail"] in {
                f"Este pedido já foi {'aprovado' if aprovado else 'recusado'}.",
                "Outra alteração está em andamento. Tente novamente."}


# --------------------------------------------------------------------------
# O banco: decisão completa, única e com as mesmas permissões
# --------------------------------------------------------------------------
def test_banco_so_aceita_decisao_completa_e_unica(engine, painel):  # noqa: F811
    cena = _cenario(engine)
    pendente, recusado, aprovado = (_pedido(painel, cena.lia, pessoa)
                                    for pessoa in (cena.ana, cena.beto, cena.nina["pessoa"]))
    assert _status(_recusar(painel, cena.paulo, recusado)(), _aprovar(painel, cena.paulo, aprovado)()) == [
        (200, ""), (200, "")]
    antes = _retrato(engine)
    decidir = f"decidida_em = now(), decisor_id = '{cena.paulo['id']}'"
    do_autor = f"decidida_em = now(), decisor_id = '{cena.lia['id']}'"
    for pedido, mudanca in (
        (pendente, "motivo_recusa = 'Fictício'"),  # motivo sem decisão
        (pendente, decidir),  # decisão sem motivo nem resultado
        (pendente, f"{decidir}, motivo_recusa = '   '"),
        (pendente, f"{decidir}, motivo_recusa = repeat('x', 2001)"),
        (pendente, f"{decidir}, motivo_recusa = 'Fictício', resultado_id = '{cena.celula}'"),
        (pendente, f"{do_autor}, motivo_recusa = 'Fictício'"),
        (pendente, f"{decidir}, motivo_recusa = 'Fictício', pessoa_id = '{cena.beto}'"),
        (pendente, f"{decidir}, resultado_id = '{cena.celula}'"),  # a indicada não lidera esta
        (recusado, "motivo_recusa = 'Outro motivo'"),
        (recusado, "decidida_em = null, decisor_id = null, motivo_recusa = null"),
        (aprovado, f"{decidir}, motivo_recusa = 'Fictício', resultado_id = null"),
    ):
        with pytest.raises(DBAPIError) as recusa:
            _executar(engine, f"update pedidos_lideranca set {mudanca} where id = :p", p=pedido)
        assert recusa.value.orig.pgcode == "23514", mudanca
    with pytest.raises(DBAPIError) as recusa:
        _executar(engine, "insert into pedidos_lideranca(igreja_id, id, autor_id, pessoa_id, nome, bairro, "
                  "cobertura, motivo_recusa) select igreja_id, gen_random_uuid(), autor_id, pessoa_id, nome, "
                  "bairro, cobertura, 'Fictício' from pedidos_lideranca where id = :p", p=pendente)
    assert recusa.value.orig.pgcode == "23514"
    assert _retrato(engine) == antes


def test_servidor_novo_em_banco_sem_a_recusa_nao_oferece_os_pedidos(engine, painel):  # noqa: F811
    """Melhor não abrir a função do que falhar na hora de decidir."""
    cena = _cenario(engine)
    fechada = (503, {"detail": "Pedidos de liderança indisponíveis no momento."})

    def respostas(caminho, *quem) -> list:
        vistas = [painel.get(ROTA + caminho, headers=alguem["headers"]) for alguem in quem]
        return [(resposta.status_code, resposta.json()) for resposta in vistas]

    _executar(engine, "revoke update (motivo_recusa) on pedidos_lideranca from authenticated")
    assert respostas("/capacidade", cena.paulo) + respostas("", cena.paulo) == [fechada] * 2
    assert respostas("/capacidade", cena.lia) == [(200, {"solicitar": True, "aprovar": False})]
    for falta in ("revoke select (motivo_recusa) on pedidos_lideranca from authenticated",
                  "alter table pedidos_lideranca rename column motivo_recusa to outro_nome"):
        _executar(engine, falta)
        for caminho in ("/capacidade", "/meus"):
            assert respostas(caminho, cena.lia, cena.paulo) == [fechada] * 2


def _estrutura(engine) -> list:  # noqa: F811
    """O desenho da tabela: colunas, regras, gatilho e quem pode o quê."""
    return [_executar(engine, consulta) for consulta in (
        """select attname, attnotnull, attacl::text from pg_attribute
           where attrelid = 'public.pedidos_lideranca'::regclass and attnum > 0 order by 1""",
        """select conname, pg_get_constraintdef(oid) from pg_constraint
           where conrelid = 'public.pedidos_lideranca'::regclass order by 1""",
        """select pg_get_functiondef(oid), proacl::text from pg_proc
           where oid = 'public.pedidos_lideranca_preservar_historico()'::regprocedure""",
        """select tgname, tgenabled from pg_trigger
           where tgrelid = 'public.pedidos_lideranca'::regclass""",
        """select relacl::text, relrowsecurity, relforcerowsecurity,
                  (select count(*) from pg_policy where polrelid = c.oid)
           from pg_class c where c.oid = 'public.pedidos_lideranca'::regclass""",
    )]


def test_motivo_tem_as_permissoes_das_outras_colunas_da_decisao(engine):  # noqa: F811
    permissoes = {(papel, operacao) for papel, operacao, tem in _executar(engine, """
        select papel, operacao, has_column_privilege(papel, 'public.pedidos_lideranca', 'motivo_recusa', operacao)
        from unnest(array['anon', 'authenticated', 'service_role']) papel,
             unnest(array['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) operacao""") if tem}
    assert permissoes == {("authenticated", "SELECT"), ("authenticated", "UPDATE")}
    [tabela] = _estrutura(engine)[-1]
    assert tuple(tabela)[1:] == (True, True, 1)


def test_migration_roda_de_novo_e_desiste_rapido_se_a_tabela_esta_ocupada(engine, painel):  # noqa: F811
    cena = _cenario(engine)
    _pedido(painel, cena.lia, cena.ana)
    assert _status(_recusar(painel, cena.paulo, _pedido(painel, cena.lia, cena.beto))(),
                   _aprovar(painel, cena.paulo, _pedido(painel, cena.lia, cena.nina["pessoa"]))()) == [
        (200, ""), (200, "")]
    antes = _retrato(engine), _estrutura(engine)
    # Sem o limite do arquivo, vale este, e o teste cai em vez de esperar para sempre.
    banco = engine.url.set(drivername="postgresql").update_query_dict({"options": "-clock_timeout=9s"})
    banco = banco.render_as_string(hide_password=False)

    def aplicar_de_novo() -> None:
        _executar(engine, "delete from schema_migrations where name = :n", n=RECUSA)
        _apply(banco, RECUSA)

    aplicar_de_novo()
    assert (_retrato(engine), _estrutura(engine)) == antes

    with engine.begin() as ocupado:
        ocupado.exec_driver_sql("select 1 from pedidos_lideranca")  # uma tela lendo a lista
        inicio = time.monotonic()
        with pytest.raises(psycopg2.errors.LockNotAvailable):
            aplicar_de_novo()
        assert 1.9 < time.monotonic() - inicio < 8
    assert (_retrato(engine), _estrutura(engine)) == antes
    aplicar_de_novo()
    assert (_retrato(engine), _estrutura(engine)) == antes
