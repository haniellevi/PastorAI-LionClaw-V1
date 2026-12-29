"""Ensaio dos pedidos do líder à Central, em PostgreSQL 17 e pelo app inteiro.

Opt-in via ``RLS_TEST_DATABASE_URL`` (guard D5.1 de ``conftest_rls``). Banco, app e
encontros determinísticos são os de ``test_salvar_ao_mesmo_tempo_pg17``, mas aqui a trava
de ``CELULAS_REQUESTS_ENABLED`` é a de verdade, ligada só dentro do teste. Os pedidos vão
no formato que o painel manda. Dados fictícios.
"""
from __future__ import annotations

import json
import uuid
from collections.abc import Callable
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event

from app.config import get_settings
from app.routers.cell_requests import _require_requests_enabled
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_cap20_u1_pg17 import engine, template  # noqa: F401 - fixtures reutilizadas
from tests.test_cap20_u1_pg17_concorrencia import _Call, _Holder
from tests.test_salvar_ao_mesmo_tempo_pg17 import (  # noqa: F401 - fixtures reutilizadas
    _celula,
    _concluir_ou_esperar,
    _conta,
    _encontros,
    _executar,
    _igreja,
    _pessoa,
    _status,
    http,
)

pytestmark = pytest.mark.rls_integration

# Tipo do pedido: campo proposto, o que o líder erra, o que corrige e onde a tela mostra.
# "ana" e "beto" são membros da célula.
CAMPOS = {
    "alterar_dia": ("dia_reuniao", "Segunda-feira", "Sexta-feira", "diaReuniao"),
    "alterar_horario": ("horario", "19:00", "19:30", "horario"),
    "alterar_endereco": ("endereco", "Rua Errada, 10", "Rua Certa, 20", "endereco"),
    "alterar_anfitriao": ("anfitriao_id", "ana", "beto", "anfitriaoId"),
    "alterar_auxiliar": ("auxiliar_id", "ana", "beto", "auxiliarId"),
}
DE_MEMBRO = ("transferir_membro", "remover_membro")
RECADO = "Confira e mande de novo."
SO_A_CENTRAL = "Transferência e remoção de membro são geridas pela Central de Célula."
JA_ABERTO = "Já existe uma solicitação aberta conflitante para esta célula"
JA_DECIDIDO = "Solicitação já foi decidida por outra aprovação"
ANA_SAIU = "Ana Fictícia não está mais na célula de origem. Peça um ajuste ao líder."


@pytest.fixture()
def painel(http, monkeypatch) -> TestClient:  # noqa: F811
    del http.app.dependency_overrides[_require_requests_enabled]
    monkeypatch.setattr(get_settings(), "celulas_requests_enabled", True)
    return http


# --------------------------------------------------------------------------
# Cadastro e telas
# --------------------------------------------------------------------------
def _ficha(engine, igreja, nome) -> uuid.UUID:  # noqa: F811
    pessoa = _pessoa(engine, igreja)
    _executar(engine, "update pessoas set nome = :n, apto_lider = true where id = :p", n=nome, p=pessoa)
    return pessoa


def _cenario(engine) -> SimpleNamespace:  # noqa: F811
    """Lia lidera Ana, Beto e Nina, que já tem acesso. Paulo e Rute decidem na Central."""
    igreja = _igreja(engine)

    def conta(papel, nome):
        return _conta(engine, igreja, papel, pessoa=_ficha(engine, igreja, nome))

    lia, otto = conta("lider_celula", "Lia Fictícia"), conta("lider_celula", "Otto Fictício")
    cena = SimpleNamespace(
        igreja=igreja, lia=lia, otto=otto, nina=conta("membro", "Nina Fictícia"),
        paulo=conta("pastor", "Paulo Fictício"), rute=conta("admin", "Rute Fictícia"),
        ana=_ficha(engine, igreja, "Ana Fictícia"), beto=_ficha(engine, igreja, "Beto Fictício"),
        celula=_celula(engine, igreja, lia["pessoa"]), outra=_celula(engine, igreja, otto["pessoa"]))
    _executar(engine, "update celulas set nome = 'Célula da Lia', dia_reuniao = 'Quinta-feira', "
              "horario = '20:00', endereco = 'Rua Antiga, 1' where id = :c", c=cena.celula)
    _executar(engine, "update celulas set nome = 'Célula do Otto' where id = :c", c=cena.outra)
    for pessoa in (cena.ana, cena.beto, cena.nina["pessoa"]):
        _executar(engine, "insert into celula_membro(igreja_id, celula_id, pessoa_id, papel) "
                  "values (:i, :c, :p, 'membro')", i=igreja, c=cena.celula, p=pessoa)
        _executar(engine, "update pessoas set celula_id = :c where id = :p", c=cena.celula, p=pessoa)
    return cena


def _proposta(cena, tipo) -> dict:
    ana, beto, nina = str(cena.ana), str(cena.beto), str(cena.nina["pessoa"])
    if tipo in CAMPOS:
        campo, _, certo, _ = CAMPOS[tipo]
        return {campo: {"ana": ana, "beto": beto}.get(certo, certo)}
    return {
        "transferir_membro": {"pessoa_id": ana, "celula_destino_id": str(cena.outra)},
        "remover_membro": {"pessoa_id": beto},
        "multiplicacao": {"nome_nova_celula": "Célula da Nina", "novo_lider_id": nina,
                          "membros_transferidos_ids": [ana, nina]},
    }[tipo]


def _pedir(painel, cena, tipo, proposta=None, *, quem=None, celula=None) -> Callable:
    corpo = {"celula_id": str(celula or cena.celula), "tipo": tipo, "motivo": "Motivo fictício",
             "payload_proposto": proposta or _proposta(cena, tipo)}
    return lambda: painel.post("/cell-requests", json=corpo, headers=(quem or cena.lia)["headers"])


def _refazer(painel, cena, pedido, proposta) -> Callable:
    return lambda: painel.put(f"/cell-requests/{pedido}/resubmit", headers=cena.lia["headers"],
                              json={"payload_proposto": proposta})


def _aprovar(painel, quem, pedido) -> Callable:
    """O painel manda uma chave nova a cada clique em Aprovar."""
    return lambda: painel.post(f"/cell-requests/{pedido}/approve", headers=quem["headers"],
                               json={"idempotency_key": str(uuid.uuid4())})


def _responder(painel, quem, pedido, acao) -> Callable:
    """Recusar (``reject``), devolver (``request-adjustment``) ou desistir (``cancel``)."""
    corpo = {} if acao == "cancel" else {"observacao_central": RECADO}
    return lambda: painel.post(f"/cell-requests/{pedido}/{acao}", headers=quem["headers"], json=corpo)


def _aberto(engine, painel, cena, tipo) -> str:  # noqa: F811
    """Um pedido aguardando. Os de membro, que o líder não abre mais, entram pelo banco."""
    if tipo not in DE_MEMBRO:
        criado = _pedir(painel, cena, tipo)()
        assert (criado.status_code, criado.json()["status"]) == (201, "aguardando"), criado.text
        return criado.json()["id"]
    proposta = _proposta(cena, tipo)
    return str(_executar(
        engine, "insert into celula_solicitacao(igreja_id, celula_id, solicitante_id, pessoa_id, tipo, "
        "payload_proposto) values (:i, :c, :l, :p, :t, cast(:j as jsonb)) returning id",
        i=cena.igreja, c=cena.celula, l=cena.lia["pessoa"], p=proposta["pessoa_id"], t=tipo,
        j=json.dumps(proposta))[0][0])


def _pedidos(painel, quem, status=None) -> list[dict]:
    resposta = painel.get("/cell-requests", params={"status": status} if status else None,
                          headers=quem["headers"])
    assert resposta.status_code == 200, resposta.text
    return resposta.json()["items"]


def _lido(painel, quem, pedido) -> dict:
    """O pedido como a tela recebe. A lista e o detalhe dizem a mesma coisa."""
    [na_lista] = [p for p in _pedidos(painel, quem) if p["id"] == pedido]
    detalhe = painel.get(f"/cell-requests/{pedido}", headers=quem["headers"]).json()
    assert detalhe.items() >= na_lista.items()
    return na_lista


def _celula_na_tela(painel, cena, celula=None) -> dict:
    vistas = [painel.get(f"/cells/{celula or cena.celula}", headers=quem["headers"]).json()
              for quem in (cena.lia, cena.paulo)]
    assert vistas[0] == vistas[1]  # o líder e a Central veem a mesma coisa
    return vistas[0]


def _membros(painel, cena, celula) -> set[uuid.UUID]:
    resposta = painel.get(f"/cells/{celula}/membros", headers=cena.paulo["headers"])
    return {uuid.UUID(membro["pessoaId"]) for membro in resposta.json()}


def _celulas(engine, cena) -> dict[str, uuid.UUID]:  # noqa: F811
    return dict(tuple(linha) for linha in _executar(
        engine, "select nome, id from celulas where igreja_id = :i", i=cena.igreja))


def _retrato(engine) -> list:  # noqa: F811
    """Tudo o que uma decisão poderia mudar fora do próprio pedido."""
    return [_executar(engine, f"select t::text from {tabela} t order by 1")
            for tabela in ("celulas", "celula_membro", "pessoas", "user_roles", "multiplicacoes")]


ORIGEM_INATIVA = {"detail": "A célula de origem está inativa"}
ORIGEM_MUDOU = {"detail": "A liderança ou a célula de origem mudou desde a solicitação"}


def _pedidos_e_eventos(engine, cena) -> list:  # noqa: F811
    return [_executar(engine, f"select t::text from {tabela} t where igreja_id = :i order by 1",
                      i=cena.igreja)
            for tabela in ("celula_solicitacao", "celula_solicitacao_evento")]


@pytest.mark.parametrize("tipo", [*CAMPOS, "multiplicacao"])
def test_novo_pedido_exige_origem_ativa_ainda_que_a_lideranca_permaneca(engine, painel, tipo):  # noqa: F811
    cena = _cenario(engine)
    lista = painel.get("/cells/me/leading", headers=cena.lia["headers"])
    assert (lista.status_code, [c["id"] for c in lista.json()]) == (200, [str(cena.celula)])
    _executar(engine, "update celulas set ativo = false where id = :c", c=cena.celula)
    lista = painel.get("/cells/me/leading", headers=cena.lia["headers"])
    assert (lista.status_code, lista.json()) == (200, [])
    assert _executar(engine, "select lider_id from celulas where id = :c", c=cena.celula) == [
        (cena.lia["pessoa"],)]
    antes = _retrato(engine)

    fazer = _pedir(painel, cena, tipo)
    resposta = fazer()
    assert (resposta.status_code, resposta.json()) == (409, ORIGEM_INATIVA)
    assert _pedidos_e_eventos(engine, cena) == [[], []]
    assert _pedidos(painel, cena.lia) == _pedidos(painel, cena.paulo, "aguardando") == []
    assert _retrato(engine) == antes

    _executar(engine, "update celulas set ativo = true where id = :c", c=cena.celula)
    criou = fazer()
    assert (criou.status_code, criou.json()["status"]) == (201, "aguardando")
    pedido = criou.json()["id"]
    [na_fila] = _pedidos(painel, cena.paulo, "aguardando")
    assert na_fila["id"] == pedido
    detalhe = painel.get(f"/cell-requests/{pedido}", headers=cena.lia["headers"]).json()
    assert [e["acao"] for e in detalhe["eventos"]] == ["criada"]
    gravado = _pedidos_e_eventos(engine, cena)
    repeticao = fazer()
    assert (repeticao.status_code, repeticao.json()["detail"]) == (409, JA_ABERTO)
    assert _pedidos_e_eventos(engine, cena) == gravado


@pytest.mark.parametrize("mudanca", ["desativar", "trocar_lider"])
def test_criacao_espera_mudanca_na_origem_em_transacao(engine, painel, mudanca):  # noqa: F811
    cena = _cenario(engine)
    terceiro = _Holder(engine)
    chamada = _Call(_pedir(painel, cena, "alterar_dia"))
    try:
        if mudanca == "desativar":
            terceiro.run("update celulas set ativo = false where id = :c", c=cena.celula)
        else:
            terceiro.run("update celulas set lider_id = :p where id = :c",
                         p=cena.otto["pessoa"], c=cena.celula)
        chamada.start()
        _concluir_ou_esperar(engine, chamada)
        esperou = chamada.is_alive()
    finally:
        terceiro.release(commit=True)
    resposta = chamada.outcome()
    esperado = (409, ORIGEM_INATIVA) if mudanca == "desativar" else (404, {"detail": "Célula não encontrada"})
    assert (resposta.status_code, resposta.json()) == esperado
    assert esperou
    assert _pedidos_e_eventos(engine, cena) == [[], []]


def test_origem_inativa_nao_muda_as_recusas_de_acesso_ou_de_destino(engine, painel):  # noqa: F811
    cena, vizinha = _cenario(engine), _cenario(engine)
    _executar(engine, "update celulas set ativo = false where id = :c", c=cena.outra)
    for quem, alvo in ((cena.otto, cena.celula), (cena.nina, cena.outra),
                       (vizinha.lia, cena.outra), (cena.lia, uuid.uuid4())):
        negado = _pedir(painel, cena, "alterar_dia", quem=quem, celula=alvo)()
        assert (negado.status_code, negado.json()) == (404, {"detail": "Célula não encontrada"})
    fazer = _pedir(painel, cena, "alterar_dia")
    sem_token = painel.post("/cell-requests", json={"celula_id": str(cena.celula), "tipo": "alterar_dia",
                                                   "payload_proposto": _proposta(cena, "alterar_dia")})
    assert sem_token.status_code == 401
    _executar(engine, "update app_users set status = 'revogado' where id = :u", u=cena.lia["id"])
    assert fazer().status_code == 403
    _executar(engine, "update app_users set status = 'ativo' where id = :u", u=cena.lia["id"])
    _executar(engine, "update celulas set lider_id = :p where id = :c",
              p=cena.otto["pessoa"], c=cena.celula)
    trocou = fazer()
    assert (trocou.status_code, trocou.json()) == (404, {"detail": "Célula não encontrada"})
    _executar(engine, "update celulas set lider_id = :p where id = :c",
              p=cena.lia["pessoa"], c=cena.celula)
    for tipo in DE_MEMBRO:
        negado = _pedir(painel, cena, tipo)()
        assert (negado.status_code, negado.json()["detail"]) == (403, SO_A_CENTRAL)
    assert _pedidos_e_eventos(engine, cena) == [[], []]

    legado = _aberto(engine, painel, cena, "transferir_membro")
    antes = _pedidos_e_eventos(engine, cena)
    destino = _aprovar(painel, cena.paulo, legado)()
    assert (destino.status_code, destino.json()) == (
        409, {"detail": "celula_destino_id: a célula de destino está inativa"})
    assert _pedidos_e_eventos(engine, cena) == antes
    assert fazer().status_code == 201


def test_origem_inativa_preserva_historico_e_permite_rejeitar_pedido_anterior(engine, painel):  # noqa: F811
    cena = _cenario(engine)
    fazer = _pedir(painel, cena, "alterar_dia")
    pedido = _aberto(engine, painel, cena, "alterar_dia")
    assert _responder(painel, cena.paulo, pedido, "request-adjustment")().status_code == 200
    proposta = {"dia_reuniao": "Sábado"}
    reenviar = _refazer(painel, cena, pedido, proposta)
    _executar(engine, "update celulas set ativo = false where id = :c", c=cena.celula)
    antes = _pedidos_e_eventos(engine, cena)
    negado = reenviar()
    assert (negado.status_code, negado.json()) == (409, ORIGEM_MUDOU)
    assert _pedidos_e_eventos(engine, cena) == antes

    _executar(engine, "update celulas set ativo = true where id = :c", c=cena.celula)
    assert reenviar().status_code == 200
    _executar(engine, "update celulas set ativo = false where id = :c", c=cena.celula)
    antes = _pedidos_e_eventos(engine, cena)
    negado = _aprovar(painel, cena.paulo, pedido)()
    assert (negado.status_code, negado.json()) == (409, ORIGEM_MUDOU)
    assert _pedidos_e_eventos(engine, cena) == antes
    assert _responder(painel, cena.paulo, pedido, "reject")().status_code == 200
    assert _pedidos(painel, cena.paulo, "aguardando") == []
    [anterior] = _pedidos(painel, cena.lia)
    assert (anterior["id"], anterior["status"], anterior["observacao_central"]) == (
        pedido, "rejeitada", RECADO)
    detalhe = painel.get(f"/cell-requests/{pedido}", headers=cena.lia["headers"]).json()
    assert [e["acao"] for e in detalhe["eventos"]] == [
        "criada", "ajuste_solicitado", "reenviada", "rejeitada"]
    _executar(engine, "update celulas set ativo = true where id = :c", c=cena.celula)
    repetido = fazer()
    assert repetido.status_code == 201 and repetido.json()["id"] != pedido
    novo = repetido.json()["id"]
    aprovar = _aprovar(painel, cena.paulo, novo)
    assert aprovar().status_code == 200
    _executar(engine, "update celulas set ativo = false where id = :c", c=cena.celula)
    aprovado = _pedidos_e_eventos(engine, cena)
    resposta = aprovar()
    assert (resposta.status_code, resposta.json()["id"], resposta.json()["status"]) == (200, novo, "aprovada")
    assert _pedidos_e_eventos(engine, cena) == aprovado


# --------------------------------------------------------------------------
# Do pedido ao efeito
# --------------------------------------------------------------------------
@pytest.mark.parametrize("tipo", CAMPOS)
def test_pedido_devolvido_refeito_e_aprovado_muda_a_celula(engine, painel, tipo):  # noqa: F811
    cena = _cenario(engine)
    campo, errado, _, na_tela = CAMPOS[tipo]
    errada = {campo: str(getattr(cena, errado, errado))}
    certa = _proposta(cena, tipo)
    antes = _celula_na_tela(painel, cena)

    pedido = _pedir(painel, cena, tipo, errada)().json()["id"]
    assert [p["id"] for p in _pedidos(painel, cena.paulo, "aguardando")] == [pedido]
    assert _status(_responder(painel, cena.paulo, pedido, "request-adjustment")()) == [(200, "")]
    [devolvido] = _pedidos(painel, cena.lia)
    assert (devolvido["status"], devolvido["observacao_central"]) == ("ajuste_solicitado", RECADO)
    assert _status(_refazer(painel, cena, pedido, certa)()) == [(200, "")]
    [refeito] = _pedidos(painel, cena.paulo, "aguardando")
    assert (refeito["id"], refeito["payload_proposto"]) == (pedido, certa)
    assert _celula_na_tela(painel, cena) == antes  # só muda quando a Central aprova

    assert _status(_aprovar(painel, cena.paulo, pedido)()) == [(200, "")]
    assert _celula_na_tela(painel, cena) == {**antes, na_tela: certa[campo]}

    historico = painel.get(f"/cell-requests/{pedido}", headers=cena.lia["headers"]).json()["eventos"]
    lia, paulo = str(cena.lia["pessoa"]), str(cena.paulo["pessoa"])
    assert [(e["acao"], e["autor_id"], e["payload_snapshot"]) for e in historico] == [
        ("criada", lia, errada), ("ajuste_solicitado", paulo, errada),
        ("reenviada", lia, certa), ("aprovada", paulo, certa)]


@pytest.mark.parametrize("tipo", [*CAMPOS, "multiplicacao", *DE_MEMBRO])
def test_pedido_recusado_nao_muda_nada(engine, painel, tipo):  # noqa: F811
    cena = _cenario(engine)
    pedido = _aberto(engine, painel, cena, tipo)
    antes = _retrato(engine)

    assert _status(_responder(painel, cena.paulo, pedido, "reject")()) == [(200, "")]
    [recusado] = _pedidos(painel, cena.lia)
    recado = RECADO
    if tipo == "multiplicacao":
        recado = f"A Central recusou a solicitação. Confira o motivo abaixo.\n{RECADO}"
    assert (recusado["status"], recusado["observacao_central"]) == ("rejeitada", recado)
    assert _aprovar(painel, cena.rute, pedido)().status_code == 409
    assert _retrato(engine) == antes
    if tipo not in DE_MEMBRO:  # recusado, o líder pode pedir de novo
        assert _pedir(painel, cena, tipo)().status_code == 201


@pytest.mark.parametrize("tipo", DE_MEMBRO)
def test_mudar_membro_nao_parte_do_lider(engine, painel, tipo):  # noqa: F811
    """Regra em vigor. Um pedido antigo, de antes dela, a Central ainda decide."""
    cena = _cenario(engine)
    recusa = _pedir(painel, cena, tipo)()
    assert (recusa.status_code, recusa.json()["detail"]) == (403, SO_A_CENTRAL)
    assert _pedidos(painel, cena.paulo) == []

    devolvido = _aberto(engine, painel, cena, tipo)
    assert _status(_responder(painel, cena.paulo, devolvido, "request-adjustment")()) == [(200, "")]
    assert _refazer(painel, cena, devolvido, _proposta(cena, tipo))().status_code == 403
    assert _status(_responder(painel, cena.lia, devolvido, "cancel")()) == [(200, "")]
    assert _membros(painel, cena, cena.celula) == {cena.ana, cena.beto, cena.nina["pessoa"]}

    assert _status(_aprovar(painel, cena.paulo, _aberto(engine, painel, cena, tipo))()) == [(200, "")]
    if tipo == "transferir_membro":
        assert _membros(painel, cena, cena.celula) == {cena.beto, cena.nina["pessoa"]}
        assert _membros(painel, cena, cena.outra) == {cena.ana}
    else:
        assert _membros(painel, cena, cena.celula) == {cena.ana, cena.nina["pessoa"]}


def test_multiplicacao_do_pedido_a_celula_nova(engine, painel):  # noqa: F811
    cena = _cenario(engine)
    pedido = _aberto(engine, painel, cena, "multiplicacao")
    certa = {**_proposta(cena, "multiplicacao"), "dia_reuniao": "Sábado", "horario": "18:00",
             "endereco": "Rua Nova, 3", "anfitriao_id": str(cena.ana), "auxiliar_id": str(cena.ana)}
    assert _status(_responder(painel, cena.paulo, pedido, "request-adjustment")(),
                   _refazer(painel, cena, pedido, certa)()) == [(200, "")] * 2
    assert set(_celulas(engine, cena)) == {"Célula da Lia", "Célula do Otto"}
    antes = _celula_na_tela(painel, cena)

    assert _status(_aprovar(painel, cena.paulo, pedido)()) == [(200, "")]
    nova = _celulas(engine, cena)["Célula da Nina"]
    vista = painel.get(f"/cells/{nova}", headers=cena.paulo["headers"]).json()
    assert {campo: vista[campo] for campo in (
        "liderId", "ativo", "diaReuniao", "horario", "endereco", "anfitriaoId", "auxiliarId")} == {
        "liderId": certa["novo_lider_id"], "ativo": True, "diaReuniao": "Sábado", "horario": "18:00",
        "endereco": "Rua Nova, 3", "anfitriaoId": str(cena.ana), "auxiliarId": str(cena.ana)}
    assert _membros(painel, cena, nova) == {cena.ana}
    assert _membros(painel, cena, cena.celula) == {cena.beto}
    assert _celula_na_tela(painel, cena) == antes
    # Nina já entra como líder: enxerga a célula dela e pode pedir pela tela.
    assert painel.get("/cells/me/leading", headers=cena.nina["headers"]).json() == [
        {"id": str(nova), "nome": "Célula da Nina"}]
    assert _pedir(painel, cena, "alterar_dia", quem=cena.nina, celula=nova)().status_code == 201

    # Clicar em Aprovar de novo não cria outra célula.
    assert _status(_aprovar(painel, cena.paulo, pedido)()) == [(200, "")]
    assert len(_celulas(engine, cena)) == 3


def test_multiplicacao_diz_quem_ja_saiu_da_celula(engine, painel):  # noqa: F811
    """A Central tirou alguém depois do pedido; o recado precisa dizer quem."""
    cena = _cenario(engine)
    pedido = _aberto(engine, painel, cena, "multiplicacao")
    saida = painel.post(f"/cells/{cena.celula}/membros/remover", headers=cena.paulo["headers"],
                        json={"pessoaId": str(cena.ana)})
    assert saida.status_code == 200, saida.text
    antes = _retrato(engine)

    recusa = _aprovar(painel, cena.paulo, pedido)()
    assert (recusa.status_code, recusa.json()["detail"]) == (422, ANA_SAIU)
    assert _retrato(engine) == antes
    assert [p["id"] for p in _pedidos(painel, cena.paulo, "aguardando")] == [pedido]

    sem_ana = {**_proposta(cena, "multiplicacao"), "membros_transferidos_ids": [str(cena.nina["pessoa"])]}
    assert _status(_responder(painel, cena.paulo, pedido, "request-adjustment")(),
                   _refazer(painel, cena, pedido, sem_ana)(),
                   _aprovar(painel, cena.paulo, pedido)()) == [(200, "")] * 3


def test_endereco_do_tamanho_que_o_painel_aceita(engine, painel):  # noqa: F811
    """O campo do painel vai até 300 letras; o do cadastro da célula, até 400."""
    cena = _cenario(engine)
    for letras in (300, 400):
        endereco = "R" * letras
        pedido = _pedir(painel, cena, "alterar_endereco", {"endereco": endereco})()
        assert pedido.status_code == 201, pedido.text
        assert _status(_aprovar(painel, cena.paulo, pedido.json()["id"])()) == [(200, "")]
        assert _celula_na_tela(painel, cena)["endereco"] == endereco
    assert _pedir(painel, cena, "alterar_endereco", {"endereco": "R" * 401})().status_code == 422


# --------------------------------------------------------------------------
# O que a Central lê antes de decidir
# --------------------------------------------------------------------------
def test_lista_diz_a_celula_quem_pediu_e_as_pessoas_citadas(engine, painel):  # noqa: F811
    cena = _cenario(engine)
    ana, beto, nina = str(cena.ana), str(cena.beto), str(cena.nina["pessoa"])
    citados = {
        "alterar_dia": {}, "alterar_horario": {}, "alterar_endereco": {},
        "alterar_anfitriao": {beto: "Beto Fictício"}, "alterar_auxiliar": {beto: "Beto Fictício"},
        "transferir_membro": {ana: "Ana Fictícia", str(cena.outra): "Célula do Otto"},
        "remover_membro": {beto: "Beto Fictício"},
        "multiplicacao": {ana: "Ana Fictícia", nina: "Nina Fictícia"},
    }
    abertos = {_aberto(engine, painel, cena, tipo): tipo for tipo in citados}
    # Quem foi arquivado depois continua com nome: a Central precisa saber de quem se trata.
    _executar(engine, "update pessoas set arquivada_em = now() where id = :p", p=cena.beto)
    for quem in (cena.lia, cena.paulo):
        assert {pedido["id"]: pedido["tipo"] for pedido in _pedidos(painel, quem)} == abertos
        for pedido, tipo in abertos.items():
            visto = _lido(painel, quem, pedido)
            assert (visto["celula_nome"], visto["solicitante_nome"], visto["nomes_citados"]) == (
                "Célula da Lia", "Lia Fictícia", citados[tipo]), tipo
            assert visto["payload_proposto"].items() >= _proposta(cena, tipo).items()


def test_lider_so_le_o_nome_de_quem_ele_ja_ve_em_contatos(engine, painel):  # noqa: F811
    """O pedido aceita gente de fora da célula, como o novo líder da multiplicação. O nome, não."""
    cena = _cenario(engine)
    ana, davi = str(cena.ana), str(_ficha(engine, cena.igreja, "Davi Fictício"))
    _executar(engine, "insert into celula_membro(igreja_id, celula_id, pessoa_id, papel) "
              "values (:i, :c, :p, 'membro')", i=cena.igreja, c=cena.outra, p=davi)
    pedidos = {
        _pedir(painel, cena, tipo, proposta)().json()["id"]: visiveis for tipo, proposta, visiveis in (
            ("alterar_anfitriao", {"anfitriao_id": davi}, {}),
            ("multiplicacao", {"nome_nova_celula": "Célula do Davi", "novo_lider_id": davi,
                               "membros_transferidos_ids": [ana]}, {ana: "Ana Fictícia"}))}

    def nomes(quem) -> dict:
        assert {_lido(painel, quem, pedido)["solicitante_nome"] for pedido in pedidos} == {"Lia Fictícia"}
        return {pedido: _lido(painel, quem, pedido)["nomes_citados"] for pedido in pedidos}

    todos = {pedido: {**visiveis, davi: "Davi Fictício"} for pedido, visiveis in pedidos.items()}
    assert painel.get(f"/contacts/{davi}", headers=cena.lia["headers"]).status_code == 404
    assert nomes(cena.lia) == pedidos
    assert nomes(cena.paulo) == nomes(cena.rute) == todos

    # Com a conversa dele nas mãos da Lia, ela já o vê em Contatos.
    _executar(engine, "insert into conversations(igreja_id, pessoa_id, telefone, estado, assumido_por) "
              "select igreja_id, id, telefone, 'humano', :u from pessoas where id = :p", u=cena.lia["id"], p=davi)
    assert painel.get(f"/contacts/{davi}", headers=cena.lia["headers"]).status_code == 200
    assert nomes(cena.lia) == todos


def test_id_que_nao_converte_fica_sem_nome_e_nao_derruba_a_lista(engine, painel):  # noqa: F811
    cena = _cenario(engine)
    ana = str(cena.ana)
    guardados = {str(_executar(
        engine, "insert into celula_solicitacao(igreja_id, celula_id, solicitante_id, tipo, status, "
        "payload_proposto) values (:i, :c, :l, :t, 'rejeitada', cast(:j as jsonb)) returning id",
        i=cena.igreja, c=cena.celula, l=cena.lia["pessoa"], t=tipo, j=json.dumps(proposta))[0][0]): nomes
        for tipo, proposta, nomes in (
            ("alterar_anfitriao", {"anfitriao_id": "sem-id"}, {}),
            ("transferir_membro", {"pessoa_id": ana, "celula_destino_id": "sem-id"}, {ana: "Ana Fictícia"}),
            ("transferir_membro", {"pessoa_id": 7, "celula_destino_id": ["sem-id"]}, {}),
            ("multiplicacao", {"novo_lider_id": {"id": 7}, "membros_transferidos_ids": ["sem-id", None, ana]},
             {ana: "Ana Fictícia"}),
            ("multiplicacao", {"membros_transferidos_ids": 7}, {}))}
    for quem in (cena.lia, cena.paulo):
        assert {pedido: _lido(painel, quem, pedido)["nomes_citados"] for pedido in guardados} == guardados


def test_nome_de_outra_igreja_nao_aparece(engine, painel):  # noqa: F811
    cena, vizinha = _cenario(engine), _cenario(engine)
    nina = str(cena.nina["pessoa"])
    pedido = _pedir(painel, cena, "multiplicacao", {
        "nome_nova_celula": "Célula da Nina", "novo_lider_id": nina,
        "membros_transferidos_ids": [str(vizinha.ana)]})()
    assert pedido.status_code == 201, pedido.text
    [visto] = _pedidos(painel, cena.paulo)
    assert (visto["celula_nome"], visto["nomes_citados"]) == ("Célula da Lia", {nina: "Nina Fictícia"})
    assert _pedidos(painel, vizinha.paulo) == []
    recusa = _aprovar(painel, cena.paulo, pedido.json()["id"])()
    assert (recusa.status_code, recusa.json()["detail"]) == (
        422, "Uma das pessoas citadas não está mais na célula de origem. Peça um ajuste ao líder.")


def test_lista_comprida_nao_consulta_nome_por_nome(engine, painel):  # noqa: F811
    cena, consultas = _cenario(engine), []

    def ouvir(*argumentos):
        consultas.append(argumentos[2])

    def da_lista() -> int:
        consultas.clear()
        event.listen(engine, "after_cursor_execute", ouvir)
        try:
            _pedidos(painel, cena.paulo)
        finally:
            event.remove(engine, "after_cursor_execute", ouvir)
        return len(consultas)

    _aberto(engine, painel, cena, "alterar_anfitriao")
    com_um = da_lista()
    for tipo in ("alterar_auxiliar", "multiplicacao", *DE_MEMBRO):
        _aberto(engine, painel, cena, tipo)
    assert da_lista() == com_um


# --------------------------------------------------------------------------
# Ao mesmo tempo
# --------------------------------------------------------------------------
def test_dois_pedidos_iguais_ao_mesmo_tempo_abrem_um(engine, painel):  # noqa: F811
    def preparar():
        cena = _cenario(engine)
        return _pedir(painel, cena, "alterar_dia"), _pedir(painel, cena, "alterar_dia"), cena

    for um, dois, cena in _encontros(engine, preparar):
        criado, recusado = sorted((um, dois), key=lambda resposta: resposta.status_code)
        assert (criado.status_code, recusado.status_code, recusado.json().get("detail")) == (201, 409, JA_ABERTO)
        assert [p["id"] for p in _pedidos(painel, cena.paulo)] == [criado.json()["id"]]


def test_duas_pessoas_da_central_aprovam_a_mesma_multiplicacao(engine, painel):  # noqa: F811
    def preparar():
        cena = _cenario(engine)
        pedido = _aberto(engine, painel, cena, "multiplicacao")
        return _aprovar(painel, cena.paulo, pedido), _aprovar(painel, cena.rute, pedido), cena, pedido

    for um, dois, cena, pedido in _encontros(engine, preparar):
        assert (um.status_code, dois.status_code, dois.json()["detail"]) == (200, 409, JA_DECIDIDO)
        assert len(_celulas(engine, cena)) == 3
        assert _membros(painel, cena, _celulas(engine, cena)["Célula da Nina"]) == {cena.ana}
        eventos = painel.get(f"/cell-requests/{pedido}", headers=cena.paulo["headers"]).json()["eventos"]
        assert [evento["acao"] for evento in eventos] == ["criada", "aprovada"]


@pytest.mark.parametrize("acao", ["reject", "request-adjustment", "cancel"])
def test_aprovar_e_outra_decisao_ao_mesmo_tempo_vale_uma(engine, painel, acao):  # noqa: F811
    def preparar(aprova_primeiro: bool):
        cena = _cenario(engine)
        pedido = _aberto(engine, painel, cena, "alterar_dia")
        decisoes = [_aprovar(painel, cena.paulo, pedido),
                    _responder(painel, cena.lia if acao == "cancel" else cena.rute, pedido, acao)]
        return (*(decisoes if aprova_primeiro else reversed(decisoes)), cena)

    for aprova_primeiro in (True, False):
        for um, dois, cena in _encontros(engine, lambda p=aprova_primeiro: preparar(p)):
            assert (um.status_code, dois.status_code) == (200, 409), _status(um, dois)
            dia = _celula_na_tela(painel, cena)["diaReuniao"]
            assert dia == ("Sexta-feira" if aprova_primeiro else "Quinta-feira")


@pytest.mark.parametrize("outro", ["alterar_horario", "multiplicacao"])
def test_dois_pedidos_da_mesma_celula_aprovados_ao_mesmo_tempo(engine, painel, outro):  # noqa: F811
    """Um não apaga o efeito do outro, e abrir mais um pedido no meio não atrapalha."""
    def preparar(o_outro_primeiro: bool):
        cena = _cenario(engine)
        aprovacoes = [_aprovar(painel, quem, _aberto(engine, painel, cena, tipo))
                      for quem, tipo in ((cena.paulo, "alterar_dia"), (cena.rute, outro))]
        return (*(reversed(aprovacoes) if o_outro_primeiro else aprovacoes), cena)

    for o_outro_primeiro in (True, False):
        for um, dois, cena in _encontros(engine, lambda p=o_outro_primeiro: preparar(p)):
            assert _status(um, dois) == [(200, "")] * 2
            vista = _celula_na_tela(painel, cena)
            assert vista["diaReuniao"] == "Sexta-feira"
            if outro == "alterar_horario":
                assert vista["horario"] == "19:30"
            else:
                assert _membros(painel, cena, cena.celula) == {cena.beto}


def test_pedir_enquanto_a_central_aprova_outro_pedido(engine, painel):  # noqa: F811
    def preparar(aprova_primeiro: bool):
        cena = _cenario(engine)
        pedido = _aberto(engine, painel, cena, "multiplicacao")
        chamadas = [_aprovar(painel, cena.paulo, pedido), _pedir(painel, cena, "alterar_auxiliar")]
        return (*(chamadas if aprova_primeiro else reversed(chamadas)), cena)

    for aprova_primeiro in (True, False):
        for um, dois, cena in _encontros(engine, lambda p=aprova_primeiro: preparar(p)):
            assert sorted((um.status_code, dois.status_code)) == [200, 201], _status(um, dois)
            assert [p["tipo"] for p in _pedidos(painel, cena.paulo, "aguardando")] == ["alterar_auxiliar"]


def test_duas_multiplicacoes_com_o_mesmo_novo_lider(engine, painel):  # noqa: F811
    """Otto também pede Nina, que é da célula da Lia; ela só pode liderar uma."""
    def preparar():
        cena = _cenario(engine)
        da_lia = _aberto(engine, painel, cena, "multiplicacao")
        olga = _ficha(engine, cena.igreja, "Olga Fictícia")
        _executar(engine, "insert into celula_membro(igreja_id, celula_id, pessoa_id, papel) "
                  "values (:i, :c, :p, 'membro')", i=cena.igreja, c=cena.outra, p=olga)
        do_otto = _pedir(painel, cena, "multiplicacao", {
            "nome_nova_celula": "Célula da Olga", "novo_lider_id": str(cena.nina["pessoa"]),
            "membros_transferidos_ids": [str(olga)]}, quem=cena.otto, celula=cena.outra)().json()["id"]
        return _aprovar(painel, cena.paulo, da_lia), _aprovar(painel, cena.rute, do_otto), cena, da_lia, do_otto

    for um, dois, cena, da_lia, do_otto in _encontros(engine, preparar):
        [nova] = set(_celulas(engine, cena)) - {"Célula da Lia", "Célula do Otto"}
        venceu, perdeu, pendente = (um, dois, do_otto) if nova == "Célula da Nina" else (dois, um, da_lia)
        assert (venceu.status_code, perdeu.status_code, perdeu.json()["detail"]) == (
            200, 409, "liderId: pessoa já lidera uma célula ativa")
        assert [p["id"] for p in _pedidos(painel, cena.paulo, "aguardando")] == [pendente]


@pytest.mark.parametrize("saida", ["remover", "transferir"])
def test_multiplicar_enquanto_a_central_muda_um_membro(engine, painel, saida):  # noqa: F811
    """Ana acaba em um lugar só, e quem chegou depois recebe um recado."""
    def preparar(multiplica_primeiro: bool):
        cena = _cenario(engine)
        pedido = _aberto(engine, painel, cena, "multiplicacao")
        corpo = {"pessoaId": str(cena.ana)}
        if saida == "transferir":
            corpo["celula_destino_id"] = str(cena.outra)
        chamadas = [
            _aprovar(painel, cena.paulo, pedido),
            lambda: painel.post(f"/cells/{cena.celula}/membros/{saida}", json=corpo,
                                headers=cena.rute["headers"])]
        return (*(chamadas if multiplica_primeiro else reversed(chamadas)), cena)

    vencedores = set()
    for multiplica_primeiro in (True, False):
        for um, dois, cena in _encontros(engine, lambda p=multiplica_primeiro: preparar(p)):
            aprovacao, mudanca = (um, dois) if multiplica_primeiro else (dois, um)
            onde = _executar(engine, "select c.nome from celula_membro m join celulas c on c.id = m.celula_id "
                             "where m.pessoa_id = :p and m.ativo", p=cena.ana)
            vencedores.add(aprovacao.is_success)
            if aprovacao.is_success:
                assert (mudanca.status_code, onde) == (409, [("Célula da Nina",)]), mudanca.text
            else:
                assert (aprovacao.status_code, aprovacao.json()["detail"]) == (422, ANA_SAIU)
                assert mudanca.is_success, mudanca.text
                assert onde == ([("Célula do Otto",)] if saida == "transferir" else [])
    assert vencedores == {True, False}
