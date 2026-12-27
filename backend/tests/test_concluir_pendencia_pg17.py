"""Concluir uma pendência do Hoje, em PostgreSQL 17 e pelo app inteiro.

Opt-in via ``RLS_TEST_DATABASE_URL`` (guard D5.1 de ``conftest_rls``). A igreja, a vizinha,
o gatilho de produção e o motor de atraso são os de ``test_arquivar_depois_da_decisao_pg17``;
os encontros, os de ``test_salvar_ao_mesmo_tempo_pg17``. Dados fictícios.
"""
from __future__ import annotations

import datetime as dt
import uuid
from itertools import product
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy.orm import Session

from app.domain.conversations import parse_message_event
from app.workers.queue_worker import IngestionResult, ingest_message_event_ex
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_arquivar_depois_da_decisao_pg17 import casa  # noqa: F401 - fixture reutilizada
from tests.test_cap20_u1_pg17 import engine, template  # noqa: F401 - fixtures reutilizadas
from tests.test_cap20_u1_pg17_concorrencia import ROW, _await_waiters, _Call, _Holder
from tests.test_salvar_ao_mesmo_tempo_pg17 import (  # noqa: F401 - fixtures reutilizadas
    OUTRA_ALTERACAO,
    _celula,
    _conta,
    _encontros,
    _executar,
    _pessoa,
    _status,
    http,
)

pytestmark = pytest.mark.rls_integration

FEITO = "Liguei e combinamos uma visita."
CONEXAO = "Escalonamento SLA: Conectar nova decisao a uma celula"
CONSOLIDACAO = "Escalonamento SLA: Consolidação aguardando conexão"
FONOVISITA = "Escalonamento SLA: Fonovisita de consolidação pendente"


def _agir(casa, quem, item, acao, **corpo):  # noqa: F811
    return casa.pedir(quem, "POST", f"/work-queue/{item}/action", {"action": acao, **corpo})


def _concluir(casa, quem, item, mensagem=FEITO):  # noqa: F811
    return _agir(casa, quem, item, "resolve", mensagem=mensagem)


def _anotar(casa, quem, item, mensagem="Anotação comum"):  # noqa: F811
    return casa.pedir(quem, "POST", f"/work-queue/{item}/message", {"mensagem": mensagem})


def _mensagem(casa, pessoa):  # noqa: F811
    """A pessoa escreve para o número da igreja: o caminho da fila até a mensagem ficar guardada."""
    instancia = f"ficticia-{casa.id}"
    _executar(casa.engine, "insert into whatsapp_connections(igreja_id, instance) values (:i, :n) "
              "on conflict do nothing", i=casa.id, n=instancia)
    (telefone,), = _executar(casa.engine, "select telefone from pessoas where id = :p", p=pessoa)
    evento = parse_message_event({"event": "messages.upsert", "instance": instancia, "data": {
        "key": {"remoteJid": f"{telefone}@s.whatsapp.net", "fromMe": False, "id": uuid.uuid4().hex},
        "message": {"conversation": "Mensagem fictícia"}}})

    def chegar() -> IngestionResult:
        with Session(casa.engine, autoflush=False, expire_on_commit=False) as db:
            return ingest_message_event_ex(db, evento).result

    return chegar


def _situacao(casa, item) -> tuple:  # noqa: F811
    return tuple(_executar(casa.engine, "select status::text, responsavel_id, contexto "
                           "from work_queue_items where id = :q", q=item)[0])


def _da_fila(casa, pessoa, tipo) -> uuid.UUID:  # noqa: F811
    return _executar(casa.engine, "select id from work_queue_items where igreja_id = :i "
                     "and pessoa_id = :p and tipo::text = :t", i=casa.id, p=pessoa, t=tipo)[0][0]


def _avisos(casa) -> dict[str, str]:  # noqa: F811
    """Os avisos de atraso da igreja e a situação de cada um."""
    return dict(tuple(linha) for linha in _executar(
        casa.engine, "select titulo, status::text from work_queue_items "
        "where igreja_id = :i and titulo like 'Escalonamento SLA:%'", i=casa.id))


def _conversa(casa, pessoa, *, estado="ia", assumido_por=None) -> uuid.UUID:  # noqa: F811
    conversa = uuid.uuid4()
    _executar(casa.engine, "insert into conversations(id, igreja_id, pessoa_id, telefone, estado, assumido_por) "
              "select :c, igreja_id, id, telefone, :e, :a from pessoas where id = :p",
              c=conversa, e=estado, a=assumido_por, p=pessoa)
    return conversa


def _conversas(casa, pessoa) -> list[tuple]:  # noqa: F811
    return [tuple(linha) for linha in _executar(
        casa.engine, "select c.id, c.estado::text, c.assumido_por, c.numero_oficial, c.ultima_mensagem, "
        "c.telefone = p.telefone from conversations c join pessoas p on p.id = c.pessoa_id "
        "where c.igreja_id = :i and c.pessoa_id = :p", i=casa.id, p=pessoa)]


def _fio(casa, pessoa) -> tuple[int, int]:  # noqa: F811
    """Quantas conversas a pessoa tem e quantas mensagens há nelas."""
    return tuple(_executar(casa.engine, "select count(distinct c.id), count(m.id) from conversations c "
                           "left join messages m on m.conversation_id = c.id where c.pessoa_id = :p", p=pessoa)[0])


def _anotacoes(casa) -> list[tuple]:  # noqa: F811
    """Tudo o que foi escrito nas conversas da igreja, na ordem."""
    return [tuple(linha) for linha in _executar(
        casa.engine, "select conversation_id, direcao::text, autor::text, autor_nome, enviado_por, "
        "provider_message_id, agent_reply_state, tipo, texto from messages where igreja_id = :i "
        "order by criado_em, id", i=casa.id)]


# --------------------------------------------------------------------------
# Quem conclui
# --------------------------------------------------------------------------
@pytest.mark.parametrize("quem", ["responsavel", "pastor", "admin"])
def test_conclui_o_responsavel_o_pastor_ou_o_administrador(casa, quem):  # noqa: F811
    lider = _conta(casa.engine, casa.id, "lider_celula")
    autores = {"responsavel": lider, "admin": casa.admin, "pastor": _conta(casa.engine, casa.id, "pastor")}
    item, outro = casa.item(casa.pessoa(), "fonovisita"), casa.item(casa.pessoa(), "fonovisita")
    assert _status(_agir(casa, casa.admin, item, "assign", responsavelId=str(lider["id"]))) == [(200, "")]

    resposta = _concluir(casa, autores[quem], item)

    assert (resposta.status_code, resposta.json()) == (
        200, {"status": "resolvido", "itemId": str(item), "responsavelId": str(lider["id"])})
    assert _situacao(casa, item)[:2] == ("resolvido", lider["id"])
    lista = casa.pedir(casa.admin, "GET", "/work-queue").json()["items"]
    assert [i["id"] for i in lista] == [str(outro)]


def test_quem_nao_responde_pela_pendencia_nao_conclui(casa):  # noqa: F811
    """Os líderes de igreja inteira veem a pendência, mas antes precisam assumir."""
    def conta(papel, igreja=None):
        return _conta(casa.engine, igreja or casa.id, papel)

    rebaixado = conta("lider_g12")
    atendimento, item = casa.item(casa.pessoa(), "atendimento"), casa.item(casa.pessoa(), "fonovisita")
    assert _status(_agir(casa, rebaixado, atendimento, "assume")) == [(200, "")]
    _executar(casa.engine, "update user_roles set papel = 'membro' where user_id = :u", u=rebaixado["id"])

    assume = "Só quem está com a pendência, o pastor ou o administrador pode concluir. Assuma primeiro."
    for quem, alvo, codigo, detalhe in (
        (conta("lider_g12"), item, 403, assume),
        (casa.consolidador, item, 403, assume),
        (conta("lider_celula"), item, 404, "Item não encontrado"),
        (conta("membro"), item, 404, "Item não encontrado"),
        (rebaixado, atendimento, 403, "Você não pode resolver itens deste tipo"),
        (conta("pastor", casa.vizinha.id), item, 404, "Item não encontrado"),
        (casa.vizinha.admin, item, 404, "Item não encontrado"),
    ):
        recusa = _concluir(casa, quem, alvo)
        assert (recusa.status_code, recusa.json()) == (codigo, {"detail": detalhe})
    assert _situacao(casa, item)[0] == "aberto" and _situacao(casa, atendimento)[0] == "assumido"
    assert _anotacoes(casa) == _anotacoes(casa.vizinha) == []

    lider = conta("lider_g12")
    assert _status(_agir(casa, lider, item, "assume"), _concluir(casa, lider, item)) == [(200, "")] * 2


# --------------------------------------------------------------------------
# O que foi feito
# --------------------------------------------------------------------------
def test_concluir_exige_dizer_em_poucas_palavras_o_que_foi_feito(casa):  # noqa: F811
    item = casa.item(casa.pessoa(), "visitante")
    for corpo in ({}, {"mensagem": None}, {"mensagem": ""}, {"mensagem": " \n "}):
        recusa = _agir(casa, casa.admin, item, "resolve", **corpo)
        assert (recusa.status_code, recusa.json()) == (
            422, {"detail": "Escreva em poucas palavras o que foi feito."})
    assert _concluir(casa, casa.admin, item, "x" * 501).status_code == 422
    assert (_situacao(casa, item)[0], _anotacoes(casa)) == ("aberto", [])
    assert _status(_concluir(casa, casa.admin, item, f" {'x' * 500} ")) == [(200, "")]


def test_o_texto_fica_guardado_como_a_anotacao_da_fila(casa):  # noqa: F811
    """Mesma forma da anotação: é ela que deixa o texto fora do que o robô lê e do que foi enviado."""
    pessoa, pastor = casa.pessoa(), _conta(casa.engine, casa.id, "pastor")
    conversa = _conversa(casa, pessoa, estado="humano", assumido_por=casa.admin["id"])
    item = casa.item(pessoa, "atendimento")
    assert _status(_anotar(casa, pastor, item),
                   _concluir(casa, pastor, item, f"  {FEITO}  ")) == [(200, "")] * 2
    comum, conclusao = _anotacoes(casa)
    assert comum == (conversa, "out", "humano", None, None, None, None, "texto", "Conta Fictícia [Pastor]: Anotação comum")
    assert conclusao == (*comum[:-1], f"Conta Fictícia [Pastor]: {FEITO}")
    assert _conversas(casa, pessoa) == [(conversa, "humano", casa.admin["id"], True, conclusao[-1], True)]


def test_responsavel_conclui_mesmo_sem_estar_com_a_conversa(casa):  # noqa: F811
    """Anotar numa conversa pede que ela esteja com o líder. Concluir não, e a conversa não muda de mãos."""
    pessoa, lider = casa.pessoa(), _conta(casa.engine, casa.id, "lider_celula")
    conversa = _conversa(casa, pessoa, estado="humano", assumido_por=casa.admin["id"])
    item = casa.item(pessoa, "visitante")
    _agir(casa, casa.admin, item, "assign", responsavelId=str(lider["id"]))
    assert _anotar(casa, lider, item).status_code == 404
    assert _status(_concluir(casa, lider, item)) == [(200, "")]
    texto = f"Conta Fictícia [Líder de Célula]: {FEITO}"
    assert [(nota[0], nota[-1]) for nota in _anotacoes(casa)] == [(conversa, texto)]
    assert _conversas(casa, pessoa) == [(conversa, "humano", casa.admin["id"], True, texto, True)]


def test_pessoa_sem_conversa_ganha_uma_e_o_robo_continua_atendendo(casa):  # noqa: F811
    pessoa = casa.pessoa()
    assert _status(_concluir(casa, casa.admin, casa.item(pessoa, "visitante"))) == [(200, "")]
    (conversa, *resto), = _conversas(casa, pessoa)
    assert resto == ["ia", None, True, f"Conta Fictícia [Admin]: {FEITO}", True]
    assert [nota[0] for nota in _anotacoes(casa)] == [conversa]


@pytest.mark.parametrize("contexto", [None, "Semana fictícia"])
def test_pendencia_sem_pessoa_guarda_o_texto_nela_mesma(casa, contexto):  # noqa: F811
    item = casa.item(None, "relatorio", contexto=contexto)
    assert _status(_concluir(casa, casa.admin, item)) == [(200, "")]
    texto = f"Conta Fictícia [Admin]: {FEITO}"
    assert _situacao(casa, item) == ("resolvido", None, f"{contexto}\n{texto}" if contexto else texto)
    assert _anotacoes(casa) == []


# --------------------------------------------------------------------------
# O aviso de atraso
# --------------------------------------------------------------------------
def test_concluir_fecha_na_hora_o_aviso_que_nasceu_da_pendencia(casa):  # noqa: F811
    pessoa, outra = casa.pessoa(), casa.pessoa()
    casa.decidir(pessoa, "visitante")
    casa.prazo_vencido()
    assert _avisos(casa) == dict.fromkeys((CONEXAO, CONSOLIDACAO, FONOVISITA), "aberto")

    assert _status(_concluir(casa, casa.admin, _da_fila(casa, pessoa, "fonovisita"))) == [(200, "")]
    assert _avisos(casa) == {CONEXAO: "aberto", CONSOLIDACAO: "aberto", FONOVISITA: "resolvido"}

    # O motor abre dois avisos pela mesma conexão: o da pendência e o da consolidação.
    assert _status(_concluir(casa, casa.admin, _da_fila(casa, pessoa, "conectar_celula"))) == [(200, "")]
    assert _avisos(casa) == dict.fromkeys((CONEXAO, CONSOLIDACAO, FONOVISITA), "resolvido")

    casa.decidir(outra, "visitante")
    fila = casa.fila(pessoa)
    casa.prazo_vencido()
    casa.prazo_vencido()
    assert casa.fila(pessoa) == fila, "nada nasce de novo"
    assert [status for *_, status in casa.fila(outra)] == ["aberto"] * 5


def _vincular(casa, pessoa, _consolidacao):  # noqa: F811
    celula = _celula(casa.engine, casa.id, _pessoa(casa.engine, casa.id))
    return casa.pedir(casa.admin, "POST", f"/contacts/{pessoa}/cell", {"celulaId": str(celula)})


def _confirmar(*etapas, concluir=False):
    def acontecer(casa, _pessoa_, consolidacao):  # noqa: F811
        for etapa in etapas[:-1]:
            assert _status(casa.confirmar(consolidacao, etapa)) == [(200, "")]
        return casa.confirmar(consolidacao, etapas[-1], concluir=concluir)
    return acontecer


CAMINHOS = {
    "vincular à célula": (_vincular, {CONEXAO, CONSOLIDACAO}),
    "confirmar a conexão": (_confirmar("conectou_celula"), {CONSOLIDACAO}),
    "confirmar a fonovisita": (_confirmar("fonovisita"), {FONOVISITA}),
    "encerrar a consolidação": (_confirmar("conectou_celula", "fonovisita", concluir=True), {CONSOLIDACAO, FONOVISITA}),
}


@pytest.mark.parametrize("quando", ["antes do aviso", "depois do aviso"])
@pytest.mark.parametrize("caminho", CAMINHOS)
def test_pendencia_resolvida_por_outro_caminho_nao_deixa_aviso(casa, caminho, quando):  # noqa: F811
    acontecer, resolvidos = CAMINHOS[caminho]
    todos, pessoa = {CONEXAO, CONSOLIDACAO, FONOVISITA}, casa.pessoa()
    consolidacao = casa.decidir(pessoa, "visitante")
    if quando == "depois do aviso":
        casa.prazo_vencido()
        assert _avisos(casa) == dict.fromkeys(todos, "aberto")
    assert _status(acontecer(casa, pessoa, consolidacao)) == [(200, "")]

    esperado = dict.fromkeys(todos - resolvidos, "aberto")
    if quando == "depois do aviso":
        esperado |= dict.fromkeys(resolvidos, "resolvido")
    for _ in range(2):  # a passada seguinte do motor, e mais uma
        casa.prazo_vencido()
        assert _avisos(casa) == esperado


def test_decisao_nova_volta_a_esperar_a_conexao(casa):  # noqa: F811
    """O que resolveu a decisão antiga não vale para a que veio depois."""
    pessoa = casa.pessoa()
    casa.decidir(pessoa, "visitante")
    assert _status(casa.arquivar(pessoa), casa.reativar(pessoa)) == [(200, "")] * 2
    casa.decidir(pessoa, "visitante")
    casa.prazo_vencido()
    assert _avisos(casa) == dict.fromkeys((CONEXAO, CONSOLIDACAO, FONOVISITA), "aberto")


def test_etapa_registrada_sem_confirmar_ainda_espera_a_conexao(casa):  # noqa: F811
    consolidacao = casa.decidir(casa.pessoa(), "visitante")
    _executar(casa.engine, "insert into consolidacao_etapas(igreja_id, consolidacao_id, etapa, concluida) "
              "values (:i, :c, 'conectou_celula', false)", i=casa.id, c=consolidacao)
    casa.prazo_vencido()
    assert _avisos(casa)[CONSOLIDACAO] == "aberto"


@pytest.mark.parametrize("fim", ["concluida = true", "abandonada_em = now()"])
def test_consolidacao_antiga_encerrada_sem_etapa_fecha_o_aviso(casa, fim):  # noqa: F811
    consolidacao = casa.decidir(casa.pessoa(), "visitante")
    casa.prazo_vencido()
    _executar(casa.engine, f"update consolidacoes set {fim} where id = :c", c=consolidacao)
    casa.prazo_vencido()
    assert _avisos(casa) == {CONEXAO: "aberto", CONSOLIDACAO: "resolvido", FONOVISITA: "aberto"}


def test_aviso_que_sobrou_aberto_fecha_na_passada_seguinte(casa):  # noqa: F811
    """É o que já existe em produção, e o que sobra se o aviso nascer no meio da conclusão."""
    pessoa = casa.pessoa()

    def aviso(origem, status="aberto", texto="SLA fonovisita sem resposta do líder"):
        return casa.item(pessoa, "atendimento", "Escalonamento SLA: Item fictício",
                         f"{texto} (work_queue:{origem})", status)

    resolvida, aberta = casa.item(pessoa, "fonovisita", status="resolvido"), casa.item(pessoa, "fonovisita")
    fecham = [aviso(resolvida), aviso(resolvida, "assumido"), aviso(resolvida, None), aviso(uuid.uuid4())]
    ficam = [aviso(aberta), casa.item(pessoa, "atendimento", contexto="Pediu oração"),
             aviso(resolvida, texto="Escrito à mão")]
    casa.prazo_vencido()
    assert [_situacao(casa, item)[0] for item in fecham] == ["resolvido"] * 4
    assert [_situacao(casa, item)[0] for item in ficam] == ["aberto"] * 3


def test_concluir_so_o_aviso_nao_resolve_a_pendencia_nem_abre_outro(casa):  # noqa: F811
    pessoa = casa.pessoa()
    casa.decidir(pessoa, "celula")
    casa.prazo_vencido()
    assert _status(_concluir(casa, casa.admin, _da_fila(casa, pessoa, "atendimento"))) == [(200, "")]
    casa.prazo_vencido()
    assert _avisos(casa) == {FONOVISITA: "resolvido"}
    assert _situacao(casa, _da_fila(casa, pessoa, "fonovisita"))[0] == "aberto"


# --------------------------------------------------------------------------
# Repetido e ao mesmo tempo
# --------------------------------------------------------------------------
def test_concluir_de_novo_avisa_que_ja_foi_e_nao_anota_outra_vez(casa):  # noqa: F811
    item = casa.item(casa.pessoa(), "visitante", status=None)
    assert _status(_concluir(casa, casa.admin, item)) == [(200, "")]
    recusa = _concluir(casa, casa.admin, item)
    assert (recusa.status_code, recusa.json()["detail"]["status"]) == (409, "resolvido")
    assert _agir(casa, casa.admin, item, "assume").status_code == 409, "concluída não volta para a lista"
    assert len(_anotacoes(casa)) == 1


def test_dois_concluindo_ao_mesmo_tempo_deixam_uma_anotacao(engine, casa):  # noqa: F811
    pastor = _conta(engine, casa.id, "pastor")

    def preparar():
        item = casa.item(casa.pessoa(), "visitante")
        return lambda: _concluir(casa, casa.admin, item), lambda: _concluir(casa, pastor, item)

    for vez, (um, dois) in enumerate(_encontros(engine, preparar), start=1):
        assert sorted((um.status_code, dois.status_code)) == [200, 409]
        assert len(_anotacoes(casa)) == vez


@pytest.mark.parametrize("com_conversa", [False, True], ids=["sem_conversa", "com_conversa"])
@pytest.mark.parametrize("concluir_primeiro", [True, False], ids=["concluir_antes", "arquivar_antes"])
def test_concluir_ao_mesmo_tempo_que_arquivam(engine, casa, concluir_primeiro, com_conversa):  # noqa: F811
    """O arquivamento trava a pessoa e depois a fila por id: aqui, o aviso vem antes da pendência."""

    def preparar():
        pessoa = casa.pessoa()
        casa.decidir(pessoa, "celula")
        if com_conversa:
            _conversa(casa, pessoa)
        casa.prazo_vencido()
        _executar(engine, "update work_queue_items set id = overlay(id::text placing '00000000' from 1)::uuid "
                  "where igreja_id = :i and pessoa_id = :p and tipo = 'atendimento'", i=casa.id, p=pessoa)
        item, notas = _da_fila(casa, pessoa, "fonovisita"), len(_anotacoes(casa))
        pedidos = [lambda: _concluir(casa, casa.admin, item), lambda: casa.arquivar(pessoa)]
        return (*(pedidos if concluir_primeiro else reversed(pedidos)), pessoa, notas)

    for um, dois, pessoa, notas in _encontros(engine, preparar):
        concluiu, arquivou = (um, dois) if concluir_primeiro else (dois, um)
        assert _status(arquivou) == [(200, "")]
        assert concluiu.status_code in (200, 409) and OUTRA_ALTERACAO not in concluiu.text, concluiu.text
        assert {status for *_, status in casa.fila(pessoa)} == {"resolvido"}
        assert len(_anotacoes(casa)) == notas + (concluiu.status_code == 200)


@pytest.mark.parametrize("com_conversa", [False, True], ids=["sem_conversa", "com_conversa"])
@pytest.mark.parametrize("concluir_primeiro", [True, False], ids=["concluir_antes", "vincular_antes"])
def test_concluir_ao_mesmo_tempo_que_vinculam(engine, casa, concluir_primeiro, com_conversa):  # noqa: F811
    """Vincular trava a célula, a pessoa e depois a mesma pendência de conexão."""

    def preparar():
        pessoa, celula = casa.pessoa(), _celula(engine, casa.id, _pessoa(engine, casa.id))
        casa.decidir(pessoa, "visitante")
        if com_conversa:
            _conversa(casa, pessoa)
        item, notas = _da_fila(casa, pessoa, "conectar_celula"), len(_anotacoes(casa))
        pedidos = [lambda: _concluir(casa, casa.admin, item), lambda: casa.pedir(
            casa.admin, "POST", f"/contacts/{pessoa}/cell", {"celulaId": str(celula)})]
        return (*(pedidos if concluir_primeiro else reversed(pedidos)), item, notas)

    for um, dois, item, notas in _encontros(engine, preparar):
        concluiu, vinculou = (um, dois) if concluir_primeiro else (dois, um)
        assert _status(vinculou) == [(200, "")]
        assert concluiu.status_code in (200, 409) and OUTRA_ALTERACAO not in concluiu.text, concluiu.text
        assert _situacao(casa, item)[0] == "resolvido"
        assert len(_anotacoes(casa)) == notas + (concluiu.status_code == 200)


ABREM_CONVERSA = {
    "concluir": lambda casa, _pessoa_, item: lambda: _concluir(casa, casa.admin, item),
    "anotar": lambda casa, _pessoa_, item: lambda: _anotar(casa, casa.admin, item),
    "mensagem": lambda casa, pessoa, _item: _mensagem(casa, pessoa),
}


@pytest.mark.parametrize(("um", "dois", "com_conversa"), [
    *((um, dois, False) for um, dois in product(ABREM_CONVERSA, repeat=2)),
    ("concluir", "mensagem", True), ("mensagem", "concluir", True)])
def test_a_pessoa_nunca_fica_com_duas_conversas(engine, casa, um, dois, com_conversa):  # noqa: F811
    """A decisão de visitante abre duas pendências, e a pessoa pode escrever enquanto alguém conclui.

    Com duas conversas, a fila deixa de aceitar as mensagens dela.
    """

    def preparar():
        pessoa = casa.pessoa()
        if com_conversa:
            _conversa(casa, pessoa)
        pedidos = [ABREM_CONVERSA[lado](casa, pessoa, casa.item(pessoa, tipo))
                   for lado, tipo in ((um, "conectar_celula"), (dois, "fonovisita"))]
        return (*pedidos, pessoa)

    for *respostas, pessoa in _encontros(engine, preparar):
        assert {getattr(r, "status_code", r) for r in respostas} <= {200, IngestionResult.REGISTERED}
        assert _fio(casa, pessoa) == (1, 2)
        assert _mensagem(casa, pessoa)() is IngestionResult.REGISTERED


@pytest.mark.parametrize("concluir_primeiro", [True, False], ids=["concluir_antes", "motor_antes"])
def test_concluir_enquanto_o_motor_abre_o_aviso(engine, casa, concluir_primeiro):  # noqa: F811
    def preparar():
        pessoa = casa.pessoa()
        casa.decidir(pessoa, "celula")
        item = _da_fila(casa, pessoa, "fonovisita")
        pedidos = [lambda: _concluir(casa, casa.admin, item), casa.prazo_vencido]
        return (*(pedidos if concluir_primeiro else reversed(pedidos)), pessoa)

    for um, dois, pessoa in _encontros(engine, preparar):
        assert _status(um if concluir_primeiro else dois) == [(200, "")]
        casa.prazo_vencido()
        assert {status for *_, status in casa.fila(pessoa)} == {"resolvido"}


def test_concluir_espera_a_mensagem_que_esta_chegando(engine, casa):  # noqa: F811
    """Quem recebe a mensagem trava a conversa e depois a pessoa; concluir segue a mesma ordem."""
    pessoa = casa.pessoa()
    conversa, item = _conversa(casa, pessoa), casa.item(pessoa, "visitante")
    chegada, chamada = _Holder(engine), _Call(lambda: _concluir(casa, casa.admin, item))
    try:
        chegada.run("select id from conversations where id = :c for update", c=conversa)
        chamada.start()
        _await_waiters(engine, 1, ROW)
        chegada.run("select id from pessoas where id = :p for update", p=pessoa)
    finally:
        chegada.release()
    assert _status(chamada.outcome()) == [(200, "")]


def test_travas_cruzadas_pedem_para_tentar_de_novo(engine, casa):  # noqa: F811
    pessoa = casa.pessoa()
    conversa, item = _conversa(casa, pessoa), casa.item(pessoa, "visitante")
    outro, chamada = _Holder(engine), _Call(lambda: _concluir(casa, casa.admin, item))
    try:
        outro.run("set local deadlock_timeout = '60s'")  # quem desiste é a conclusão
        outro.run("select id from work_queue_items where id = :q for update", q=item)
        chamada.start()
        _await_waiters(engine, 1, ROW)
        outro.run("select id from conversations where id = :c for update", c=conversa)
        resposta = chamada.outcome()
    finally:
        outro.release()
    assert (resposta.status_code, resposta.json()) == (
        409, {"detail": "Outra alteração estava em andamento. Tente de novo."})
    assert _anotacoes(casa) == []


# --------------------------------------------------------------------------
# Trocar o responsável
# --------------------------------------------------------------------------
@pytest.mark.parametrize(("papel", "troca"), [
    ("pastor", True), ("admin", True), ("lider_g12", False), ("lider_consol", False)])
def test_so_pastor_e_administrador_trocam_quem_esta_cuidando(casa, papel, troca):  # noqa: F811
    errado, certo = (_conta(casa.engine, casa.id, "lider_celula") for _ in range(2))
    item = casa.item(casa.pessoa(), "fonovisita")
    assert _status(_agir(casa, casa.admin, item, "assign", responsavelId=str(errado["id"]))) == [(200, "")]

    resposta = _agir(casa, _conta(casa.engine, casa.id, papel), item, "assign", responsavelId=str(certo["id"]))

    assert resposta.status_code == (200 if troca else 409), resposta.text
    assert _situacao(casa, item)[:2] == ("assumido", (certo if troca else errado)["id"])
    corpo = resposta.json() if troca else resposta.json()["detail"]
    assert (corpo["status"], corpo["responsavelId"]) == ("assumido", str((certo if troca else errado)["id"]))


# --------------------------------------------------------------------------
# A lista
# --------------------------------------------------------------------------
@pytest.mark.parametrize("rota", ["/work-queue", "/work-queue/snapshot"])
def test_a_lista_traz_o_nome_da_pessoa(casa, rota):  # noqa: F811
    pessoa = casa.pessoa()  # a vizinha tem uma pendência que aponta para ela
    _executar(casa.engine, "update pessoas set nome = 'Marta Fictícia' where id = :p", p=pessoa)
    com, sem = casa.item(pessoa, "visitante"), casa.item(None, "relatorio")
    consolidador = casa.item(pessoa, "conectar_celula")

    def nomes(quem):
        return {i["id"]: i["pessoaNome"] for i in casa.pedir(quem, "GET", rota).json()["items"]}

    assert nomes(casa.admin) == {str(com): "Marta Fictícia", str(sem): None, str(consolidador): "Marta Fictícia"}
    assert nomes(casa.consolidador) == {str(com): "Marta Fictícia", str(consolidador): "Marta Fictícia"}
    assert None in nomes(casa.vizinha.admin).values()
    assert "Marta Fictícia" not in nomes(casa.vizinha.admin).values()


# --------------------------------------------------------------------------
# Relatórios pendentes do resumo
# --------------------------------------------------------------------------
def test_relatorios_pendentes_do_hoje_sao_os_da_central(casa, monkeypatch):  # noqa: F811
    from app.services import cell_health_service

    # 00:30 UTC já é dia 11 em UTC, mas ainda é dia 10 em São Paulo.
    clock = dt.datetime(2026, 6, 11, 0, 30, tzinfo=dt.timezone.utc)
    local_day = clock.astimezone(ZoneInfo("America/Sao_Paulo")).date()
    def _at_clock(count, instant):
        def pending(db, igreja_id, *, lider_id=None, now=None):
            return count(db, igreja_id, lider_id=lider_id, now=instant)
        return pending

    original = cell_health_service.now_in_sao_paulo
    monkeypatch.setattr(cell_health_service, "now_in_sao_paulo", lambda now=None: original(now or clock))
    monkeypatch.setattr(cell_health_service, "count_pending_reports",
                        _at_clock(cell_health_service.count_pending_reports, clock))
    from app.routers import dashboard
    monkeypatch.setattr(dashboard, "count_pending_reports",
                        _at_clock(dashboard.count_pending_reports, clock))

    lider = _conta(casa.engine, casa.id, "lider_celula", pessoa=_pessoa(casa.engine, casa.id))
    sem_celula = _conta(casa.engine, casa.id, "lider_celula", pessoa=_pessoa(casa.engine, casa.id))
    dele, inativa = (_celula(casa.engine, casa.id, lider["pessoa"]) for _ in range(2))
    _executar(casa.engine, "update celulas set ativo = false where id = :c", c=inativa)
    de_outro = _celula(casa.engine, casa.id, casa.admin["pessoa"])
    da_vizinha = _celula(casa.engine, casa.vizinha.id, casa.vizinha.admin["pessoa"])
    for igreja, celula, dias, hora, status, relatorio in (
        (casa.id, dele, 0, "21:30", "planejada", "pendente"),        # conta
        (casa.id, dele, -1, None, "realizada", "pendente"),           # sem hora definida
        (casa.id, dele, -2, "20:00", "planejada", "enviado"),
        (casa.id, dele, -3, "20:00", "cancelada", "pendente"),
        (casa.id, dele, 0, "21:31", "planejada", "pendente"),
        (casa.id, inativa, -4, "20:00", "planejada", "pendente"),     # célula inativa
        (casa.id, de_outro, -5, "20:00", "planejada", "pendente"),    # só na igreja inteira
        (casa.vizinha.id, da_vizinha, -6, "20:00", "planejada", "pendente"),
    ):
        _executar(casa.engine, "insert into celula_reuniao(igreja_id, celula_id, data, hora, status, relatorio_status) "
                  "values (:i, :c, :d, :h, :s, :r)",
                  i=igreja, c=celula, d=local_day + dt.timedelta(days=dias), h=hora, s=status, r=relatorio)

    def hoje(quem):
        return casa.pedir(quem, "GET", "/dashboard/overview").json()["relatoriosPendentes"]

    pastor = _conta(casa.engine, casa.id, "pastor")
    da_central = casa.pedir(pastor, "GET", "/cell-central/dashboard").json()["relatorios_pendentes"]
    assert (da_central, hoje(pastor), hoje(casa.admin), hoje(casa.consolidador)) == (2, 2, 2, 0)
    assert (hoje(lider), hoje(sem_celula), hoje(casa.vizinha.admin)) == (1, 0, 1)
