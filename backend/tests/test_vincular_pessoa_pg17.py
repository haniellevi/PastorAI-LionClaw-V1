"""Ligar uma conta do painel a uma Pessoa, em PostgreSQL 17 e pelo app inteiro.

Opt-in via ``RLS_TEST_DATABASE_URL`` (guard D5.1 de ``conftest_rls``). Cadastro, app e
encontros determinísticos são os de ``test_salvar_ao_mesmo_tempo_pg17``: um lado para
depois de cada comando, com as travas na mão, e o outro segue até concluir ou aparecer
esperando. Dados fictícios.
"""
from __future__ import annotations

import uuid
from collections.abc import Callable
from types import SimpleNamespace

import psycopg2.errors
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.exc import ProgrammingError
from sqlalchemy.orm import Session

from app.db.tenant_session import mark_cross_tenant
from app.services.brevo import get_brevo_client
from app.services.clerk import get_clerk_client
from app.services.invite_identity import get_invite_identity_db
from app.services.rate_limit import get_rate_limiter
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_cap07a_responsabilidades_pg17 import _apply, _TokenClerk
from tests.test_cap20_u1_pg17 import (  # noqa: F401 - fixtures reutilizadas
    _as_tenant,
    _delete,
    engine,
    template,
)
from tests.test_cap20_u1_pg17_concorrencia import ROW, WAIT, _await_waiters, _Call, _Holder
from tests.test_cap58c_e5_registro_pg17 import _corpo, _url
from tests.test_salvar_ao_mesmo_tempo_pg17 import (  # noqa: F401 - fixtures reutilizadas
    OUTRA_ALTERACAO,
    _administrador,
    _celula,
    _conta,
    _encontros,
    _executar,
    _igreja,
    _parada,
    _pessoa,
    _status,
    _tela_da_equipe,
    _tela_da_ficha,
    http,
)

pytestmark = pytest.mark.rls_integration

MIGRATION = "20261025_100000_team_pessoa.sql"
PESSOA_FORA = "Selecione uma Pessoa ativa com interesse ministerial"
JA_LIGADA = "Esta Pessoa já está vinculada a outra conta ({}). Desvincule essa conta primeiro."
REVOGADA = "Esta conta foi revogada e não pode ser ligada. Para dar acesso de novo, convide com outro e-mail."
LIDERANCA = "Transfira ou encerre a liderança antes de alterar o vínculo"
LIDERA_CELULA = "Transfira ou encerre a liderança da célula antes de revogar este acesso"
CONVITE_INVALIDO = "Convite inválido ou expirado. Peça um novo."
CONVITE_MUDOU = "O vínculo mudou. Atualize o convite antes de ativar o acesso."
SEM_VINCULO = "Vincule seu usuário a um cadastro de pessoa antes de avaliar"
A_PROPRIA = "Não é permitido avaliar a própria aptidão"


def _vincular(http, quem, conta, pessoa) -> Callable:  # noqa: F811
    corpo = {"pessoaId": str(pessoa) if pessoa else None}
    return lambda: http.put(f"/team/{conta['id']}/pessoa", json=corpo, headers=quem["headers"])


def _decidir(http, quem, pessoa) -> Callable:  # noqa: F811
    corpo = _corpo()
    return lambda: http.post(_url(pessoa), json=corpo, headers=quem["headers"])


def _conta_agora(engine, conta) -> tuple:  # noqa: F811
    """Pessoa ligada, situação e papéis."""
    return tuple(_executar(
        engine, "select u.pessoa_id, u.status, (select array_agg(r.papel::text order by r.papel::text) "
        "from user_roles r where r.user_id = u.id) from app_users u where u.id = :u", u=conta["id"])[0])


def _ja_ligada(engine, conta) -> tuple[int, str]:  # noqa: F811
    """A recusa diz qual conta já usa a Pessoa: o e-mail ou, sem ele, o nome."""
    return 409, JA_LIGADA.format(_executar(
        engine, "select coalesce(nullif(email, ''), nome) from app_users where id = :u", u=conta["id"])[0][0])


def _eventos(engine, conta) -> list[tuple]:  # noqa: F811
    return [tuple(evento) for evento in _executar(
        engine, "select operacao, pessoa_id, actor_id, igreja_id from team_pessoa_eventos "
        "where usuario_id = :u order by criado_em", u=conta["id"])]


def _retrato(engine) -> list:  # noqa: F811
    return [_executar(engine, f"select t::text from {tabela} t order by 1")
            for tabela in ("app_users", "user_roles", "team_pessoa_eventos")]


def _resposta(resposta) -> tuple[int, str]:
    """Código e recado; o recado só interessa na recusa."""
    return resposta.status_code, "" if resposta.status_code < 400 else resposta.json()["detail"]


# --------------------------------------------------------------------------
# O que o administrador faz na tela
# --------------------------------------------------------------------------
def test_administrador_liga_troca_e_desliga_a_propria_conta(engine, http):  # noqa: F811
    igreja = _igreja(engine)
    ana = _conta(engine, igreja, "admin")
    primeira, segunda = _pessoa(engine, igreja), _pessoa(engine, igreja)
    esperados: list[tuple] = []
    for pessoa, gravados in (
        (primeira, [("vincular", primeira)]),
        (primeira, []),  # repetir não grava de novo
        (segunda, [("desvincular", primeira), ("vincular", segunda)]),
        (None, [("desvincular", segunda)]),
        (None, []),
    ):
        resposta = _vincular(http, ana, ana, pessoa)()
        assert resposta.status_code == 200, resposta.text
        assert resposta.json() == {
            "usuarioId": str(ana["id"]), "pessoaId": str(pessoa) if pessoa else None}
        esperados += [(operacao, quem, ana["id"], igreja) for operacao, quem in gravados]
        assert _conta_agora(engine, ana) == (pessoa, "ativo", ["admin"])
        assert _eventos(engine, ana) == esperados


def test_pedido_incompleto_nao_desliga_a_conta(engine, http):  # noqa: F811
    igreja = _igreja(engine)
    ana = _administrador(engine, igreja)
    for corpo in ({}, {"pessoaId": "outra coisa"}, {"pessoaId": None, "papeis": ["admin"]}):
        resposta = http.put(f"/team/{ana['id']}/pessoa", json=corpo, headers=ana["headers"])
        assert resposta.status_code == 422, resposta.text
    assert _conta_agora(engine, ana) == (ana["pessoa"], "ativo", ["admin"])


def test_a_conta_ligada_registra_decisao_no_enviar(engine, http):  # noqa: F811
    igreja = _igreja(engine)
    ana, alvo = _conta(engine, igreja, "admin"), _pessoa(engine, igreja)
    assert _resposta(_decidir(http, ana, alvo)()) == (403, SEM_VINCULO)
    assert _status(_vincular(http, ana, ana, _pessoa(engine, igreja))()) == [(200, "")]
    assert _resposta(_decidir(http, ana, alvo)()) == (201, "")


def test_desligar_a_conta_nao_esconde_quem_decidiu_no_enviar(engine, http):  # noqa: F811
    igreja = _igreja(engine)
    ana, alvo = _administrador(engine, igreja), _pessoa(engine, igreja)
    _executar(engine, "update pessoas set nome = 'Nome da Ficha' where id = :p", p=ana["pessoa"])
    _executar(engine, "update app_users set nome = 'Nome da Conta' where id = :u", u=ana["id"])
    assert _resposta(_decidir(http, ana, alvo)()) == (201, "")

    def responsaveis() -> list[dict]:
        resposta = http.get(_url(alvo), headers=ana["headers"])
        assert resposta.status_code == 200, resposta.text
        return [decisao["autor"] for decisao in resposta.json()["decisoes"]]

    assert responsaveis() == [{"id": str(ana["id"]), "nome": "Nome da Ficha"}]
    assert _status(_vincular(http, ana, ana, None)()) == [(200, "")]
    assert responsaveis() == [{"id": str(ana["id"]), "nome": "Nome da Conta"}]


@pytest.mark.parametrize("ativa", [True, False], ids=["celula_ativa", "celula_encerrada"])
def test_ligar_a_quem_ja_lidera_celula_da_o_papel_de_lider(engine, http, ativa):  # noqa: F811
    igreja = _igreja(engine)
    conta, lider = _conta(engine, igreja, "membro"), _pessoa(engine, igreja)
    _executar(engine, "update celulas set ativo = :a where id = :c", a=ativa,
              c=_celula(engine, igreja, lider))
    assert _status(_vincular(http, _administrador(engine, igreja), conta, lider)()) == [(200, "")]
    papeis = ["lider_celula", "membro"] if ativa else ["membro"]
    assert _conta_agora(engine, conta) == (lider, "ativo", papeis)


RECUSAS = {
    "quem_pede_nao_e_administrador": (403, "Você não tem permissão para acessar este recurso"),
    "conta_de_outra_igreja": (404, "Usuário não encontrado"),
    "pessoa_de_outra_igreja": (404, "Pessoa não encontrada"),
    "pessoa_arquivada": (409, PESSOA_FORA),
    "pessoa_sem_interesse": (409, PESSOA_FORA),
    "pessoa_de_outra_conta": None,  # a recusa traz o e-mail: ver _ja_ligada
    "pessoa_de_outra_conta_sem_email": None,
    "conta_revogada": (409, REVOGADA),
    "trocar_quem_lidera_celula": (409, LIDERANCA),
    "desligar_quem_lidera_celula": (409, LIDERANCA),
}


@pytest.mark.parametrize("caso", RECUSAS)
def test_recusa_explica_e_nao_grava_nada(engine, http, caso):  # noqa: F811
    igreja, outra = _igreja(engine), _igreja(engine)
    lidera = caso.endswith("lidera_celula")
    quem = _conta(engine, igreja, "pastor" if caso == "quem_pede_nao_e_administrador" else "admin")
    conta = _conta(engine, outra if caso == "conta_de_outra_igreja" else igreja, "membro",
                   status="revogado" if caso == "conta_revogada" else "ativo",
                   pessoa=_pessoa(engine, igreja) if lidera else None)
    pessoa = _pessoa(engine, outra if caso == "pessoa_de_outra_igreja" else igreja,
                     arquivada=caso == "pessoa_arquivada")
    if lidera:
        _celula(engine, igreja, conta["pessoa"])
    if caso == "pessoa_sem_interesse":
        _executar(engine, "update pessoas set sem_interesse = true where id = :p", p=pessoa)
    esperado = RECUSAS[caso]
    if caso.startswith("pessoa_de_outra_conta"):
        dona = _conta(engine, igreja, "membro", pessoa=pessoa, status="revogado")
        if caso.endswith("sem_email"):
            _executar(engine, "update app_users set email = '' where id = :u", u=dona["id"])
        esperado = _ja_ligada(engine, dona)
    antes = _retrato(engine)
    pedido = _vincular(http, quem, conta, None if caso.startswith("desligar") else pessoa)
    assert _resposta(pedido()) == esperado
    assert _retrato(engine) == antes


def test_lista_da_equipe_diz_quem_esta_sem_pessoa_ativa(engine, http):  # noqa: F811
    """Só para o administrador, com os nomes de campo que o painel lê."""
    igreja, outra = _igreja(engine), _igreja(engine)
    arquivada, sem_interesse = _pessoa(engine, igreja, arquivada=True), _pessoa(engine, igreja)
    _executar(engine, "update pessoas set sem_interesse = true where id = :p", p=sem_interesse)
    admin, pastor = _administrador(engine, igreja), _conta(engine, igreja, "pastor")
    esperado = {
        admin["id"]: "ativa",
        pastor["id"]: "sem_vinculo",
        _conta(engine, igreja, "lider_g12", pessoa=arquivada)["id"]: "pessoa_inativa",
        _conta(engine, igreja, "lider_celula", pessoa=sem_interesse)["id"]: "pessoa_inativa",
        # Fora da conta da coordenação: outro papel, convite e acesso revogado.
        _conta(engine, igreja, "operador")["id"]: "sem_vinculo",
        _conta(engine, igreja, "pastor", status="convidado")["id"]: "sem_vinculo",
        _conta(engine, igreja, "pastor", status="revogado")["id"]: "sem_vinculo",
    }
    _conta(engine, outra, "pastor")

    def lista(quem) -> dict:
        resposta = http.get("/team?page=1&pageSize=100", headers=quem["headers"])
        assert resposta.status_code == 200, resposta.text
        return resposta.json()

    vista = lista(admin)
    assert {uuid.UUID(m["usuarioId"]): m["pessoaVinculo"] for m in vista["items"]} == esperado
    assert vista["sem_pessoa_ativa_coordenacao"] == 3

    vista = lista(pastor)
    assert len(vista["items"]) == len(esperado)
    assert "sem_pessoa_ativa_coordenacao" not in vista
    assert all("pessoaVinculo" not in m for m in vista["items"])


# --------------------------------------------------------------------------
# Vincular ao mesmo tempo que outra tela
# --------------------------------------------------------------------------
def _nas_duas_ordens(engine, preparar: Callable[[], tuple]):  # noqa: F811
    """``preparar`` devolve o vínculo, a outra tela e o cadastro; sai sempre nessa ordem."""
    for vinculo_primeiro in (True, False):
        def pedidos(inverter=not vinculo_primeiro):
            vinculo, outra, *cadastro = preparar()
            return (outra, vinculo, *cadastro) if inverter else (vinculo, outra, *cadastro)

        for um, dois, *cadastro in _encontros(engine, pedidos):
            yield (*((um, dois) if vinculo_primeiro else (dois, um)), *cadastro)


@pytest.mark.parametrize(
    ("tela", "de_quem"), [("editar", "nova"), ("editar", "antiga"), ("arquivar", "nova")])
def test_vincular_e_salvar_a_ficha(engine, http, tela, de_quem):  # noqa: F811
    """Editar convive com o vínculo. Arquivar, não: quem chega depois é avisado."""

    def preparar():
        igreja = _igreja(engine)
        conta = _conta(engine, igreja, "pastor", pessoa=_pessoa(engine, igreja))
        nova = _pessoa(engine, igreja)
        ficha = nova if de_quem == "nova" else conta["pessoa"]
        return (_vincular(http, _administrador(engine, igreja), conta, nova),
                _tela_da_ficha(http, _administrador(engine, igreja), tela, ficha), conta, nova, ficha)

    vistos = set()
    for vinculo, outra, conta, nova, ficha in _nas_duas_ordens(engine, preparar):
        vistos.add((vinculo.status_code, outra.status_code))
        assert vinculo.status_code == 200 or _resposta(vinculo) == (409, PESSOA_FORA)
        assert _conta_agora(engine, conta)[0] == (
            nova if vinculo.status_code == 200 else conta["pessoa"])
        gravou = "nome = 'Nome Corrigido'" if tela == "editar" else "arquivada_em is not null"
        assert _executar(engine, f"select {gravou} from pessoas where id = :p", p=ficha) == [
            (outra.status_code == 200,)]
    assert vistos == ({(200, 200)} if tela == "editar" else {(200, 409), (409, 200)})


@pytest.mark.parametrize("com_pessoa", [False, True], ids=["conta_sem_pessoa", "conta_com_pessoa"])
def test_vincular_e_revogar_o_acesso(engine, http, com_pessoa):  # noqa: F811
    def preparar():
        igreja = _igreja(engine)
        conta = _conta(engine, igreja, "pastor", pessoa=_pessoa(engine, igreja) if com_pessoa else None)
        nova = _pessoa(engine, igreja)
        return (_vincular(http, _administrador(engine, igreja), conta, nova),
                _tela_da_equipe(http, _administrador(engine, igreja), "remover_acesso", conta),
                conta, nova)

    vistos = set()
    for vinculo, revogar, conta, nova in _nas_duas_ordens(engine, preparar):
        vistos.add((vinculo.status_code, revogar.status_code))
        assert _resposta(vinculo) in [(200, ""), (409, REVOGADA)]
        assert _resposta(revogar) in [(200, ""), (409, OUTRA_ALTERACAO)]
        assert _conta_agora(engine, conta)[:2] == (
            nova if vinculo.status_code == 200 else conta["pessoa"],
            "revogado" if revogar.status_code == 200 else "ativo")
    assert vistos == {(200, 200), (200, 409), (409, 200)}


class _ClerkDeConvite(_TokenClerk):
    """O token do convite é o id da conta; os acessos criados ficam só na memória."""

    def __init__(self) -> None:
        self.acessos: list[str] = []

    def mint_invite_token(self, conta: str) -> str:
        return conta

    def verify_invite_token(self, token: str) -> str:
        return token

    def find_user_id_by_email(self, _email: str) -> None:
        return None

    def create_user(self, _email: str, _senha: str) -> str:
        self.acessos.append(f"clerk-{uuid.uuid4()}")
        return self.acessos[-1]


@pytest.mark.parametrize("com_pessoa", [True, False], ids=["convite_com_pessoa", "convite_sem_pessoa"])
def test_vincular_e_ativar_o_convite(engine, http: TestClient, com_pessoa):  # noqa: F811
    """A ativação nunca passa por cima do vínculo, e recusada não deixa nada para trás."""
    clerk, telefone = _ClerkDeConvite(), "11999990001"
    http.app.dependency_overrides[get_clerk_client] = lambda: clerk
    http.app.dependency_overrides[get_rate_limiter] = lambda: SimpleNamespace(
        enforce_ip=lambda *_: None)

    def preparar():
        igreja = _igreja(engine)
        conta = _conta(engine, igreja, "membro", status="convidado",
                       pessoa=_pessoa(engine, igreja) if com_pessoa else None)
        _executar(engine, "update app_users set clerk_user_id = null where id = :u", u=conta["id"])
        nova = _pessoa(engine, igreja)
        corpo = {"token": str(conta["id"]), "password": "senha-ficticia", "telefone": telefone}
        return (_vincular(http, _administrador(engine, igreja), conta, nova),
                lambda: http.post("/auth/activate", json=corpo), igreja, conta, nova)

    vistos = set()
    for vinculo, ativar, igreja, conta, nova in _nas_duas_ordens(engine, preparar):
        vistos.add((vinculo.status_code, ativar.status_code))
        assert _resposta(vinculo) in [(200, ""), (409, OUTRA_ALTERACAO)]
        assert _resposta(ativar) in [(200, ""), (409, CONVITE_MUDOU)]
        ativou = ativar.status_code == 200
        cadastradas = [pessoa for (pessoa,) in _executar(
            engine, "select id from pessoas where igreja_id = :i and telefone = :f", i=igreja, f=telefone)]
        assert len(cadastradas) == (ativou and not com_pessoa)
        ligada, situacao, _ = _conta_agora(engine, conta)
        assert situacao == ("ativo" if ativou else "convidado")
        assert ligada == (nova if vinculo.status_code == 200 else cadastradas[0])
        assert len(clerk.acessos) == ativou
        clerk.acessos.clear()
    assert vistos == {(200, 200), (200, 409)} | (set() if com_pessoa else {(409, 200)})


def _convites(engine, http) -> tuple[Callable, Callable]:  # noqa: F811
    """Convidar e ativar pelas telas, com o Clerk e o correio de mentira."""
    clerk = _ClerkDeConvite()

    def identidade():
        with Session(engine) as db:
            mark_cross_tenant(db, source="invite_identity_guard")
            yield db

    http.app.dependency_overrides.update({
        get_clerk_client: lambda: clerk,
        get_brevo_client: lambda: SimpleNamespace(send_invite=lambda **_: None),
        get_invite_identity_db: identidade,
        get_rate_limiter: lambda: SimpleNamespace(enforce_ip=lambda *_: None),
    })

    def convidar(quem, pessoa, email) -> dict:
        resposta = http.post("/team/invite", json={"pessoaId": str(pessoa), "email": email},
                             headers=quem["headers"])
        assert resposta.status_code == 200, resposta.text
        return {"id": resposta.json()["usuarioId"]}

    def ativar(convite) -> Callable:
        corpo = {"token": convite["id"], "password": "senha-ficticia"}
        return lambda: http.post("/auth/activate", json=corpo)

    return convidar, ativar


def test_convite_de_quem_lidera_enviado_ao_email_errado(engine, http):  # noqa: F811
    """Dá para cortar antes que ativem, e a Pessoa fica livre para o convite certo.

    Cada recusa diz o passo que falta; fazer o que ela manda leva ao fim.
    """
    convidar, ativar = _convites(engine, http)
    igreja = _igreja(engine)
    ana, lider = _administrador(engine, igreja), _pessoa(engine, igreja)
    _celula(engine, igreja, lider)

    errado, outra = convidar(ana, lider, "errado@example.invalid"), _conta(engine, igreja, "membro")
    assert _resposta(_vincular(http, ana, outra, lider)()) == (
        409, "Esta Pessoa já está vinculada a outra conta (errado@example.invalid). "
        "É um convite ainda não ativado: revogue e depois desvincule.")
    assert _resposta(_vincular(http, ana, errado, None)()) == (
        409, "Revogue o convite antes de desvincular a Pessoa")
    assert _resposta(_tela_da_equipe(http, ana, "remover_acesso", errado)()) == (200, "")
    assert _resposta(ativar(errado)()) == (400, CONVITE_INVALIDO)
    assert _conta_agora(engine, errado) == (lider, "revogado", ["membro"])

    assert _resposta(_vincular(http, ana, errado, _pessoa(engine, igreja))()) == (409, REVOGADA)
    assert _resposta(_vincular(http, ana, errado, lider)()) == (
        409, "Esta conta foi revogada e não pode ser ligada. "
        "Para dar acesso de novo, desvincule a Pessoa e convide com outro e-mail.")
    assert _resposta(_vincular(http, ana, errado, None)()) == (200, "")
    certo = convidar(ana, lider, "certo@example.invalid")
    assert _resposta(ativar(certo)()) == (200, "")
    assert _conta_agora(engine, certo) == (lider, "ativo", ["lider_celula", "membro"])


@pytest.mark.parametrize(("status", "com_login"), [("ativo", True), ("ativo", False), ("convidado", True), (None, True)],
                         ids=["ativa", "ativa_sem_login", "ja_ativada", "antiga"])
def test_conta_que_entra_no_painel_continua_presa_a_lideranca(engine, http, status, com_login):  # noqa: F811
    igreja = _igreja(engine)
    ana, conta = _administrador(engine, igreja), _conta(
        engine, igreja, "membro", pessoa=_pessoa(engine, igreja), status=status)
    if not com_login:
        _executar(engine, "update app_users set clerk_user_id = null where id = :u", u=conta["id"])
    _celula(engine, igreja, conta["pessoa"])
    assert _resposta(_tela_da_equipe(http, ana, "remover_acesso", conta)()) == (409, LIDERA_CELULA)
    assert _resposta(_vincular(http, ana, conta, None)()) == (409, LIDERANCA)
    outra = _conta(engine, igreja, "membro")
    assert _resposta(_vincular(http, ana, outra, conta["pessoa"])()) == _ja_ligada(engine, conta)
    assert _conta_agora(engine, conta)[:2] == (conta["pessoa"], status)


def test_cortar_o_convite_de_quem_lidera_enquanto_ativam(engine, http):  # noqa: F811
    """Um dos dois vence: ou o convite não vale mais, ou a conta já é de quem lidera."""
    convidar, ativar = _convites(engine, http)

    def preparar():
        igreja = _igreja(engine)
        ana, lider = _administrador(engine, igreja), _pessoa(engine, igreja)
        _celula(engine, igreja, lider)
        convite = convidar(ana, lider, f"{lider.hex}@example.invalid")
        return _tela_da_equipe(http, ana, "remover_acesso", convite), ativar(convite), convite

    vistos = set()
    for corte, ativacao, convite in _nas_duas_ordens(engine, preparar):
        respostas = _resposta(corte), _resposta(ativacao)
        vistos.add(respostas)
        assert _conta_agora(engine, convite)[1] == ("revogado" if corte.status_code == 200 else "ativo")
    assert vistos == {((200, ""), (400, CONVITE_INVALIDO)), ((409, LIDERA_CELULA), (200, ""))}


@pytest.mark.parametrize("sobre", ["outra_pessoa", "a_pessoa_do_vinculo"])
@pytest.mark.parametrize("com_pessoa", [False, True], ids=["conta_sem_pessoa", "conta_com_pessoa"])
def test_vincular_e_registrar_decisao_no_enviar(engine, http, com_pessoa, sobre):  # noqa: F811
    """O vínculo sempre fica; o registro grava ou avisa, e depois vale o vínculo novo."""

    def preparar():
        igreja = _igreja(engine)
        autor = _conta(engine, igreja, "pastor", pessoa=_pessoa(engine, igreja) if com_pessoa else None)
        nova = _pessoa(engine, igreja)
        alvo = _pessoa(engine, igreja) if sobre == "outra_pessoa" else nova
        return (_vincular(http, _administrador(engine, igreja), autor, nova),
                _decidir(http, autor, alvo), autor, nova, alvo)

    avisos = {(409, OUTRA_ALTERACAO)}
    if not com_pessoa:
        avisos.add((403, SEM_VINCULO))
    if sobre == "a_pessoa_do_vinculo":
        avisos.add((403, A_PROPRIA))
    vistos = set()
    for vinculo, decidir, autor, nova, alvo in _nas_duas_ordens(engine, preparar):
        assert _status(vinculo) == [(200, "")]
        assert _conta_agora(engine, autor)[0] == nova
        vistos.add(_resposta(decidir))
        assert _executar(engine, "select count(*) from enviar_avaliacoes where pessoa_id = :p",
                         p=alvo) == [(decidir.status_code == 201,)]
        depois = (201, "") if sobre == "outra_pessoa" else (403, A_PROPRIA)
        assert _resposta(_decidir(http, autor, alvo)()) == depois
    assert (409, OUTRA_ALTERACAO) in vistos
    assert vistos <= avisos | {(201, "")}


def test_duas_contas_disputando_a_mesma_pessoa_so_uma_fica(engine, http):  # noqa: F811
    def preparar():
        igreja = _igreja(engine)
        contas = [_conta(engine, igreja, "pastor", pessoa=_pessoa(engine, igreja)) for _ in range(2)]
        nova = _pessoa(engine, igreja)
        return (*(_vincular(http, _administrador(engine, igreja), conta, nova) for conta in contas), contas, nova)

    for um, dois, contas, nova in _encontros(engine, preparar):
        ficou = contas[0] if um.status_code == 200 else contas[1]
        assert sorted([_resposta(um), _resposta(dois)]) == [(200, ""), _ja_ligada(engine, ficou)]
        assert _executar(engine, "select count(*) from app_users where pessoa_id = :p", p=nova) == [(1,)]


def test_trocas_cruzadas_travam_as_pessoas_na_mesma_ordem(engine, http):  # noqa: F811
    """Cada conta quer a Pessoa da outra. Vale a ordem do id, e não qual é a antiga: senão
    cada troca ficaria com uma Pessoa na mão, esperando a da outra."""
    igreja = _igreja(engine)
    admin = _administrador(engine, igreja)
    contas = [_conta(engine, igreja, "pastor", pessoa=_pessoa(engine, igreja)) for _ in range(2)]
    menor, maior = sorted(conta["pessoa"] for conta in contas)
    for conta, outra in (contas, contas[::-1]):
        troca, ficha = _Call(_vincular(http, admin, conta, outra["pessoa"])), _Holder(engine)
        try:
            ficha.run("select id from pessoas where id = :p for update", p=maior)
            troca.start()
            _await_waiters(engine, 1, ROW)
            assert _executar(engine, "select id from pessoas where id = :p for update skip locked",
                             p=menor) == []  # já está com a troca
        finally:
            ficha.release()
        assert _resposta(troca.outcome()) == _ja_ligada(engine, outra)


def test_choque_de_travas_pede_para_tentar_de_novo(engine, http):  # noqa: F811
    """Quem trava a conta antes da ficha, como Enviar, pode cruzar com o vínculo."""
    igreja = _igreja(engine)
    conta, nova = _conta(engine, igreja, "pastor"), _pessoa(engine, igreja)
    pedido = _vincular(http, _administrador(engine, igreja), conta, nova)
    chamada, rival = _Call(pedido), _Holder(engine)
    try:
        rival.run("set local deadlock_timeout = '60s'")  # quem desiste é o vínculo
        rival.run("select id from app_users where id = :u for share", u=conta["id"])
        chamada.start()
        _await_waiters(engine, 1, ROW)
        rival.run("select id from pessoas where id = :p for update", p=nova)
        assert _resposta(chamada.outcome()) == (409, OUTRA_ALTERACAO)
    finally:
        rival.release()
    assert _conta_agora(engine, conta)[0] is None
    assert _status(pedido()) == [(200, "")]


def test_ligacao_feita_fora_do_app_tambem_vira_aviso(engine, http):  # noqa: F811
    """Quem grava direto no banco não trava a Pessoa: aí é o índice único que recusa."""
    igreja = _igreja(engine)
    conta, outra = _conta(engine, igreja, "pastor"), _conta(engine, igreja, "membro")
    pessoa = _pessoa(engine, igreja)
    pedido = _vincular(http, _administrador(engine, igreja), conta, pessoa)
    chamada, fora = _Call(pedido), _Holder(engine)
    try:
        fora.run("update app_users set pessoa_id = :p where id = :u", p=pessoa, u=outra["id"])
        chamada.start()
        _await_waiters(engine, 1, ROW)
    finally:
        fora.release(commit=True)
    assert _resposta(chamada.outcome()) == (409, OUTRA_ALTERACAO)
    assert _resposta(pedido()) == _ja_ligada(engine, outra)


# --------------------------------------------------------------------------
# Excluir a igreja, eventos e migration
# --------------------------------------------------------------------------
def test_excluir_a_igreja_poupa_os_eventos_e_nao_cruza_com_o_vinculo(engine, http):  # noqa: F811
    """A exclusão trava a igreja e depois as Pessoas; os eventos ficam, só com códigos."""

    def preparar():
        igreja = _igreja(engine)
        admin, conta = _administrador(engine, igreja), _conta(engine, igreja, "pastor")
        antiga, nova = _pessoa(engine, igreja), _pessoa(engine, igreja)
        assert _status(_vincular(http, admin, conta, antiga)()) == [(200, "")]
        eventos = [("vincular", antiga, admin["id"], igreja)]
        depois = [("desvincular", antiga, admin["id"], igreja), ("vincular", nova, admin["id"], igreja)]
        return (_vincular(http, admin, conta, nova), lambda: _delete(engine, igreja, None),
                igreja, conta, eventos, depois)

    def sobrou(igreja) -> list:
        return _executar(engine, "select (select count(*) from igrejas where id = :i), "
                         "(select count(*) from app_users where igreja_id = :i), "
                         "(select count(*) from pessoas where igreja_id = :i)", i=igreja)

    for vinculo, _, igreja, conta, eventos, depois in _encontros(engine, preparar):
        assert _status(vinculo) == [(200, "")]
        assert sobrou(igreja) == [(0, 0, 0)]
        assert _eventos(engine, conta) == eventos + depois

    vinculo, excluir, igreja, conta, eventos, _ = preparar()
    vinculo, exclusao = _Call(vinculo), _Call(excluir)
    with _parada(engine, lambda comandos: True) as (parou, siga):  # só com a igreja travada
        exclusao.start()
        assert parou.wait(WAIT)
        vinculo.start()
        _await_waiters(engine, 1, ROW)
        siga.set()
        exclusao.outcome()
    assert vinculo.outcome().status_code == 409, vinculo.result.text
    assert sobrou(igreja) == [(0, 0, 0)]
    assert _eventos(engine, conta) == eventos


def test_eventos_sao_da_igreja_e_ninguem_apaga(engine, http):  # noqa: F811
    igreja, outra = _igreja(engine), _igreja(engine)
    admin = _conta(engine, igreja, "admin")
    pessoa = _pessoa(engine, igreja)
    assert _status(_vincular(http, admin, admin, pessoa)()) == [(200, "")]
    total = text("select count(*) from team_pessoa_eventos")
    gravar = text("insert into team_pessoa_eventos(igreja_id, actor_id, usuario_id, pessoa_id, operacao) "
                  "values (:i, :u, :u, :p, 'vincular')").bindparams(i=igreja, u=admin["id"], p=pessoa)
    with _as_tenant(engine, igreja) as db:
        assert db.scalar(total) == 1
    for tenant, comando in ((outra, gravar), (igreja, text("delete from team_pessoa_eventos")),
                            (igreja, text("update team_pessoa_eventos set operacao = 'desvincular'"))):
        with _as_tenant(engine, tenant) as db:
            assert db.scalar(total) == (tenant == igreja)
            with pytest.raises(ProgrammingError), db.begin_nested():
                db.execute(comando)


def test_migration_recusa_pessoa_com_duas_contas_sem_mudar_nada(engine):  # noqa: F811
    igreja = _igreja(engine)
    pessoa = _pessoa(engine, igreja)
    _executar(engine, "drop table team_pessoa_eventos")
    _executar(engine, "drop index app_users_pessoa_unica_por_igreja")
    _executar(engine, "delete from schema_migrations where name = :m", m=MIGRATION)
    primeira, segunda = (_conta(engine, igreja, "membro", pessoa=pessoa) for _ in range(2))
    libpq = engine.url.set(drivername="postgresql").render_as_string(hide_password=False)

    def estado() -> tuple:
        return (_executar(engine, "select u::text from app_users u order by 1"),
                _executar(engine, "select to_regclass('team_pessoa_eventos')::text, "
                          "to_regclass('app_users_pessoa_unica_por_igreja')::text, "
                          "(select count(*) from schema_migrations where name = :m)", m=MIGRATION))

    antes = estado()
    with pytest.raises(psycopg2.errors.UniqueViolation, match="1 grupo"):
        _apply(libpq, MIGRATION)
    assert estado() == antes
    _executar(engine, "update app_users set pessoa_id = null where id = :u", u=segunda["id"])
    _apply(libpq, MIGRATION)
    assert _conta_agora(engine, primeira)[0] == pessoa
    assert estado()[1] == [("team_pessoa_eventos", "app_users_pessoa_unica_por_igreja", 1)]
