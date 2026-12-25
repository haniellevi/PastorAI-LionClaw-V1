"""Dois salvando ao mesmo tempo na mesma igreja, em PostgreSQL 17 e pelo app inteiro.

Opt-in via ``RLS_TEST_DATABASE_URL`` (guard D5.1 de ``conftest_rls``). Cada teste usa
um clone do banco modelo do CAP20 U1, com toda a cadeia de migrations. O app é o de
``create_app``, com autenticação, papéis e RLS reais; só o verificador de token do
Clerk é um dublê. Dados fictícios.

Nada depende de sorte. Um lado para com as travas na mão, o outro segue até concluir
ou aparecer esperando em ``pg_stat_activity``, e só então o primeiro continua. O
encontro se repete parando depois de cada comando do primeiro lado, a partir da sua
primeira trava.
"""
from __future__ import annotations

import json
import re
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from itertools import count

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, text
from sqlalchemy.orm import Session, sessionmaker

from app.config import get_settings
from app.db.session import get_db
from app.main import create_app
from app.routers.cell_requests import _require_requests_enabled
from app.services.billing import lock_igreja_for_billing
from app.services.clerk import get_clerk_client
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_cap07a_responsabilidades_pg17 import _auth, _TokenClerk
from tests.test_cap20_u1_pg17 import (  # noqa: F401 - fixtures reutilizadas
    _delete,
    _platform_account,
    engine,
    template,
)
from tests.test_cap20_u1_pg17_concorrencia import (
    ADVISORY,
    ROW,
    WAIT,
    _await_waiters,
    _Call,
    _Holder,
    _waiters,
)

pytestmark = pytest.mark.rls_integration

OUTRA_ALTERACAO = "Outra alteração estava em andamento. Tente de novo."
TRAVA = re.compile(
    r"\bFOR (NO KEY |KEY )?(UPDATE|SHARE)\b|\bpg_advisory_xact_lock\b|^(INSERT|UPDATE|DELETE)\b", re.I)

# Tela da ficha: método, caminho, corpo e o que fica gravado na pessoa.
FICHA = {
    "editar": ("PATCH", "", {"nome": "Nome Corrigido"}, "nome = 'Nome Corrigido'"),
    "arquivar": ("POST", "/archive", {"motivo": "Motivo fictício"}, "arquivada_em is not null"),
    "reativar": ("POST", "/unarchive", None, "arquivada_em is null"),
}
# Tela da equipe: método, caminho, corpo e o que fica gravado na conta.
ACESSO = {
    "mudar_papel": ("PUT", "/roles", {"papeis": ["membro"]},
                    "(select array_agg(r.papel::text) from user_roles r where r.user_id = u.id)"
                    " = array['membro']"),
    "remover_acesso": ("DELETE", "", None, "u.status = 'revogado'"),
}


@pytest.fixture()
def http(engine) -> TestClient:  # noqa: F811
    sessoes = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False, future=True)

    def _db():
        with sessoes() as db:
            yield db

    api = create_app()
    api.dependency_overrides[get_db] = _db
    api.dependency_overrides[get_clerk_client] = lambda: _TokenClerk()
    api.dependency_overrides[_require_requests_enabled] = lambda: None  # chave de rollout
    return TestClient(api, raise_server_exceptions=False)  # o 500 que a pessoa veria


# --------------------------------------------------------------------------
# Cadastro e pedidos
# --------------------------------------------------------------------------
def _executar(engine, sql: str, **params):  # noqa: F811
    with engine.begin() as conn:
        resultado = conn.execute(text(sql), params)
        return resultado.all() if resultado.returns_rows else None


def _igreja(engine) -> uuid.UUID:  # noqa: F811
    igreja = uuid.uuid4()
    _executar(engine, "insert into igrejas(id, nome, plano) values (:i, 'Igreja Fictícia', 'ate_100')",
              i=igreja)
    return igreja


def _pessoa(engine, igreja, *, arquivada=False) -> uuid.UUID:  # noqa: F811
    pessoa = uuid.uuid4()
    _executar(engine, "insert into pessoas(id, igreja_id, nome, telefone, tipo, arquivada_em) "
              "values (:p, :i, 'Pessoa Fictícia', :f, 'membro', case when :a then now() end)",
              p=pessoa, i=igreja, f=f"55{pessoa.int % 10**11:011d}", a=arquivada)
    return pessoa


def _conta(engine, igreja, papel, *, pessoa=None, status="ativo") -> dict:  # noqa: F811
    conta = uuid.uuid4()
    _executar(engine, "insert into app_users(id, igreja_id, clerk_user_id, nome, email, status, pessoa_id) "
              "values (:u, :i, :s, 'Conta Fictícia', :e, :st, :p)",
              u=conta, i=igreja, s=f"clerk-{conta}", e=f"{conta.hex}@example.invalid",
              st=status, p=pessoa)
    _executar(engine, "insert into user_roles(igreja_id, user_id, papel) values (:i, :u, :r)",
              i=igreja, u=conta, r=papel)
    return {"id": conta, "pessoa": pessoa, "headers": {"Authorization": f"Bearer clerk-{conta}"}}


def _administrador(engine, igreja) -> dict:  # noqa: F811
    return _conta(engine, igreja, "admin", pessoa=_pessoa(engine, igreja))


def _tela_da_ficha(http, quem, tela, pessoa) -> Callable:
    metodo, caminho, corpo, _ = FICHA[tela]
    return lambda: http.request(metodo, f"/contacts/{pessoa}{caminho}", json=corpo,
                                headers=quem["headers"])


def _tela_da_equipe(http, quem, gestao, conta) -> Callable:
    metodo, caminho, corpo, _ = ACESSO[gestao]
    return lambda: http.request(metodo, f"/team/{conta['id']}{caminho}", json=corpo,
                                headers=quem["headers"])


def _tela_de_responsabilidades(http, quem, pessoa, corrigir=None) -> Callable:
    """Registra quem responde por um setor ou, com ``corrigir``, troca um registro errado."""
    registro = {"pessoa_id": str(pessoa), "setor": "agenda", "inicio": "2026-01-01"}
    caminho, corpo = ("", registro) if corrigir is None else (
        f"/{corrigir}/retificar", {"motivo": "Motivo fictício", "correcao": registro})
    return lambda: http.post(f"/responsabilidades{caminho}", json=corpo, headers=quem["headers"])


def _celula(engine, igreja, lider) -> uuid.UUID:  # noqa: F811
    celula = uuid.uuid4()
    _executar(engine, "insert into celulas(id, igreja_id, nome, cobertura_espiritual, lider_id) "
              "values (:c, :i, 'Célula Fictícia', 'Fictícia', :l)", c=celula, i=igreja, l=lider)
    return celula


def _salvar_celula(engine, http, quem, lider) -> Callable:  # noqa: F811
    """Cria a célula já com o líder, que ganha o papel na mesma gravação."""
    _executar(engine, "update pessoas set apto_lider = true where id = :p", p=lider)
    corpo = {"nome": "Célula Nova Fictícia", "coberturaEspiritual": "Fictícia",
             "liderId": str(lider), "ativo": True}
    return lambda: http.post("/cells", json=corpo, headers=quem["headers"])


def _aprovar_multiplicacao(engine, http, quem, igreja, pessoa, novo_lider=None) -> Callable:  # noqa: F811
    """Grava a ficha de quem muda de célula e só depois o nome de quem aprovou."""
    lider = _pessoa(engine, igreja)
    celula, pedido = _celula(engine, igreja, lider), uuid.uuid4()
    if novo_lider is None:
        novo_lider = _pessoa(engine, igreja)
        _conta(engine, igreja, "pastor", pessoa=novo_lider)
    _executar(engine, "update pessoas set apto_lider = true where id = :p", p=novo_lider)
    _executar(engine, "insert into celula_membro(igreja_id, celula_id, pessoa_id, papel) "
              "values (:i, :c, :p, 'membro')", i=igreja, c=celula, p=pessoa)
    proposta = {"nome_nova_celula": "Célula Nova Fictícia", "novo_lider_id": str(novo_lider),
                "membros_transferidos_ids": [str(pessoa)], "idempotency_key": str(pedido)}
    _executar(engine, "insert into celula_solicitacao"
              "(id, igreja_id, celula_id, solicitante_id, tipo, payload_proposto) "
              "values (:s, :i, :c, :l, 'multiplicacao', cast(:j as jsonb))",
              s=pedido, i=igreja, c=celula, l=lider, j=json.dumps(proposta))
    return lambda: http.post(f"/cell-requests/{pedido}/approve", json={}, headers=quem["headers"])


def _cadastro(http, quem, telefone) -> Callable:
    corpo = {"nome": "Pessoa Nova Fictícia", "telefone": telefone, "tipo": "membro"}
    return lambda: http.post("/contacts", json=corpo, headers=quem["headers"])


def _administradores_ativos(engine, igreja) -> int:  # noqa: F811
    return _executar(engine, "select count(*) from app_users u join user_roles r on r.user_id = u.id "
                     "where u.igreja_id = :i and u.status = 'ativo' and r.papel = 'admin'",
                     i=igreja)[0][0]


# --------------------------------------------------------------------------
# Encontro determinístico
# --------------------------------------------------------------------------
@contextmanager
def _parada(engine, onde: Callable[[list[str]], bool]) -> Iterator[tuple]:  # noqa: F811
    """Quem começar primeiro para, com as travas na mão, quando ``onde`` disser.

    ``onde`` recebe os comandos dele a partir da primeira trava, inclusive.
    """
    parou, siga, comandos = threading.Event(), threading.Event(), []

    def ouvir(_conexao, _cursor, comando, *_resto):
        if parou.is_set() or not (comandos or TRAVA.search(comando)):
            return
        comandos.append(comando)
        if onde(comandos):
            parou.set()
            siga.wait(WAIT)

    event.listen(engine, "after_cursor_execute", ouvir)
    try:
        yield parou, siga
    finally:
        siga.set()
        event.remove(engine, "after_cursor_execute", ouvir)


def _concluir_ou_esperar(engine, *chamadas) -> None:  # noqa: F811
    """Volta quando cada chamada terminou ou está esperando uma linha ou um telefone travado."""
    limite = time.monotonic() + WAIT
    while time.monotonic() < limite:
        if _waiters(engine, (*ROW, *ADVISORY)) >= sum(chamada.is_alive() for chamada in chamadas):
            return
        time.sleep(0.01)
    raise AssertionError("barreira: alguém não concluiu nem ficou esperando")


def _encontros(engine, preparar: Callable[[], tuple]) -> Iterator[tuple]:  # noqa: F811
    """Um encontro por comando do primeiro lado, sempre com um cadastro novo.

    ``preparar`` devolve os dois pedidos e o que mais o teste for conferir.
    """
    for parada in count(1):
        primeiro, segundo, *cadastro = preparar()
        um, dois = _Call(primeiro), _Call(segundo)
        with _parada(engine, lambda comandos, n=parada: len(comandos) == n) as (parou, siga):
            um.start()
            while um.is_alive() and not parou.wait(0.01):
                pass
            if not parou.is_set():
                break  # terminou antes: já paramos depois de todos os comandos dele
            dois.start()
            _concluir_ou_esperar(engine, dois)
            siga.set()
            yield um.outcome(), dois.outcome(), *cadastro
    assert parada > 1, "o primeiro lado não travou nada"


def _status(*respostas) -> list[tuple[int, str]]:
    return [(r.status_code, "" if r.status_code < 400 else r.text) for r in respostas]


# --------------------------------------------------------------------------
# Dois cadastros ao mesmo tempo
# --------------------------------------------------------------------------
def test_dois_cadastros_ao_mesmo_tempo_gravam_os_dois(engine, http):  # noqa: F811
    """Os dois já inseriram a pessoa quando chegam à trava da cobrança."""
    igreja = _igreja(engine)
    admin = _administrador(engine, igreja)
    chamadas = [_Call(_cadastro(http, admin, f"6199000000{n}")) for n in (1, 2)]
    terceiro = _Holder(engine)
    try:
        terceiro.run("select id from igrejas where id = :i for key share", i=igreja)
        for chamada in chamadas:
            chamada.start()
        _concluir_ou_esperar(engine, *chamadas)
    finally:
        terceiro.release()
    assert _status(*(chamada.outcome() for chamada in chamadas)) == [(200, "")] * 2
    assert _executar(engine, "select count(*) from pessoas where igreja_id = :i "
                     "and nome = 'Pessoa Nova Fictícia'", i=igreja) == [(2,)]


def _assinatura(engine, igreja, *, limite, remota) -> None:  # noqa: F811
    _executar(engine, "insert into subscriptions(igreja_id, plano, status, limite, asaas_subscription_id) "
              "values (:i, 'ate_100', 'ativa', :l, :s)",
              i=igreja, l=limite, s=f"sub_{igreja.hex}" if remota else None)


def _cobranca(engine, igreja) -> tuple:  # noqa: F811
    assinatura = _executar(engine, "select s.pessoas, s.plano, s.limite, i.plano from subscriptions s "
                           "join igrejas i on i.id = s.igreja_id where i.id = :i", i=igreja)
    trocas = _executar(engine, "select o.from_plano, o.to_plano, o.origin, o.status "
                       "from billing_plan_change_operations o "
                       "join subscriptions s on s.id = o.subscription_id where s.igreja_id = :i",
                       i=igreja)
    return tuple(assinatura[0]), [tuple(troca) for troca in trocas]


@pytest.mark.parametrize("remota", [True, False], ids=["no_asaas", "so_local"])
@pytest.mark.parametrize("folga", [0, 1], ids=["o_primeiro_cruza", "so_os_dois_cruzam"])
def test_dois_cadastros_cruzam_o_limite_do_plano_uma_vez(engine, http, remota, folga):  # noqa: F811
    def preparar():
        igreja = _igreja(engine)
        admin = _administrador(engine, igreja)  # a pessoa dele já conta: 1 membro
        _assinatura(engine, igreja, limite=1 + folga, remota=remota)
        return (*(_cadastro(http, admin, f"6199000000{n}") for n in (1, 2)), igreja)

    if remota:  # quem troca o plano é o worker, depois de falar com o Asaas
        esperado = (3, "ate_100", 1 + folga, "ate_100"), [("ate_100", "101_200", "autoupgrade", "prepared")]
    else:
        esperado = (3, "101_200", 200, "101_200"), []

    primeiro, segundo, igreja = preparar()  # um depois do outro
    assert _status(primeiro(), segundo()) == [(200, "")] * 2
    assert _cobranca(engine, igreja) == esperado
    for um, dois, igreja in _encontros(engine, preparar):
        assert _status(um, dois) == [(200, "")] * 2
        assert _cobranca(engine, igreja) == esperado


def test_gravar_pessoa_espera_quem_esta_com_a_cobranca(engine, http):  # noqa: F811
    """Checkout e painel master travam a igreja; quem espera já enxerga a cortesia dada."""
    igreja = _igreja(engine)
    admin = _administrador(engine, igreja)
    pessoa = _pessoa(engine, igreja)
    _assinatura(engine, igreja, limite=1, remota=True)  # duas pessoas: acima do limite
    _executar(engine, "insert into planos(codigo, nome, preco_mensal) values ('cortesia', 'Cortesia', 0)")
    edicao = _Call(_tela_da_ficha(http, admin, "editar", pessoa))
    with Session(engine) as db:
        lock_igreja_for_billing(db, igreja).plano = "cortesia"
        db.flush()
        edicao.start()
        _await_waiters(engine, 1, ROW)
        db.commit()
    assert _status(edicao.outcome()) == [(200, "")]
    assert _cobranca(engine, igreja) == ((2, "cortesia", None, "cortesia"), [])


# --------------------------------------------------------------------------
# A ficha e o acesso da mesma pessoa
# --------------------------------------------------------------------------
@pytest.mark.parametrize("gestao", ACESSO)
@pytest.mark.parametrize("tela", FICHA)
def test_ficha_e_acesso_da_mesma_pessoa_gravam_os_dois(engine, http, tela, gestao):  # noqa: F811
    """Arquivar exige acesso já revogado; por isso só a edição usa conta ativa."""

    def preparar(acesso_primeiro: bool):
        igreja = _igreja(engine)
        pessoa = _pessoa(engine, igreja, arquivada=tela == "reativar")
        conta = _conta(engine, igreja, "pastor", pessoa=pessoa,
                       status="ativo" if tela == "editar" else "revogado")
        pedidos = [
            _tela_da_equipe(http, _administrador(engine, igreja), gestao, conta),
            _tela_da_ficha(http, _administrador(engine, igreja), tela, pessoa),
        ]
        return (*(pedidos if acesso_primeiro else reversed(pedidos)), pessoa, conta)

    for acesso_primeiro in (True, False):
        for um, dois, pessoa, conta in _encontros(engine, lambda p=acesso_primeiro: preparar(p)):
            assert _status(um, dois) == [(200, "")] * 2
            assert _executar(engine, f"select {FICHA[tela][3]} from pessoas where id = :p",
                             p=pessoa) == [(True,)]
            assert _executar(engine, f"select {ACESSO[gestao][3]} from app_users u where u.id = :u",
                             u=conta["id"]) == [(True,)]


@pytest.mark.parametrize(
    ("gestao", "lidera"),
    [("mudar_papel", False), ("mudar_papel", True), ("remover_acesso", False)],
    ids=["mudar_papel", "mudar_papel_de_lider", "remover_acesso"],
)
@pytest.mark.parametrize("tela", ["arquivar", "reativar", "aprovar_multiplicacao"])
def test_ficha_conclui_enquanto_mudam_o_acesso_de_quem_salva(engine, http, tela, gestao, lidera):  # noqa: F811
    """A ficha é de outra pessoa, mas o histórico aponta para a conta ou a Pessoa de quem salva.

    Quem lidera célula ativa não perde o acesso, e mudar o papel dele confere a conta de novo.
    """

    def preparar(acesso_primeiro: bool):
        igreja = _igreja(engine)
        quem_salva = _administrador(engine, igreja)
        if lidera:
            _celula(engine, igreja, quem_salva["pessoa"])
        pessoa = _pessoa(engine, igreja, arquivada=tela == "reativar")
        pedidos = [
            _tela_da_equipe(http, _administrador(engine, igreja), gestao, quem_salva),
            _tela_da_ficha(http, quem_salva, tela, pessoa) if tela in FICHA
            else _aprovar_multiplicacao(engine, http, quem_salva, igreja, pessoa),
        ]
        return tuple(pedidos if acesso_primeiro else reversed(pedidos))

    for acesso_primeiro in (True, False):
        for um, dois in _encontros(engine, lambda p=acesso_primeiro: preparar(p)):
            assert _status(um, dois) == [(200, "")] * 2


@pytest.mark.parametrize("gestao", ACESSO)
@pytest.mark.parametrize("com_pessoa", [False, True], ids=["sem_pessoa", "com_outra_pessoa"])
def test_vinculo_que_muda_no_meio_pede_para_tentar_de_novo(engine, http, com_pessoa, gestao):  # noqa: F811
    """O pedido leu a conta; antes de ele travar tudo, a conta passa a ser de outra pessoa."""
    igreja = _igreja(engine)
    conta = _conta(engine, igreja, "pastor", pessoa=_pessoa(engine, igreja) if com_pessoa else None)
    nova = _pessoa(engine, igreja)
    pedido = _tela_da_equipe(http, _administrador(engine, igreja), gestao, conta)

    def retrato():
        return [_executar(engine, f"select t::text from {tabela} t order by 1")
                for tabela in ("igrejas", "pessoas", "app_users", "user_roles")]

    chamada = _Call(pedido)
    with _parada(engine, lambda comandos: "FROM app_users" in comandos[-1]) as (parou, siga):
        chamada.start()
        assert parou.wait(WAIT)
        _executar(engine, "update app_users set pessoa_id = :p where id = :u", p=nova, u=conta["id"])
        antes = retrato()
        siga.set()
        resposta = chamada.outcome()
    assert (resposta.status_code, resposta.json()) == (409, {"detail": OUTRA_ALTERACAO})
    assert retrato() == antes
    assert _status(pedido()) == [(200, "")]


# --------------------------------------------------------------------------
# O que não pode mudar: último administrador e exclusão da igreja
# --------------------------------------------------------------------------
@pytest.mark.parametrize("segundo", ACESSO)
@pytest.mark.parametrize("primeiro", ACESSO)
def test_dois_administradores_se_retirando_sobra_um(engine, http, primeiro, segundo):  # noqa: F811
    """Vence quem travar a igreja antes; o outro é avisado."""

    def preparar():
        igreja = _igreja(engine)
        ana, bia = _administrador(engine, igreja), _administrador(engine, igreja)
        return (_tela_da_equipe(http, ana, primeiro, bia),
                _tela_da_equipe(http, bia, segundo, ana), igreja)

    for um, dois, igreja in _encontros(engine, preparar):
        assert sorted([um.status_code, dois.status_code]) == [200, 409], _status(um, dois)
        assert _administradores_ativos(engine, igreja) == 1


@pytest.mark.parametrize("gestao", ACESSO)
def test_equipe_e_painel_master_retirando_administradores_sobra_um(engine, http, gestao):  # noqa: F811
    _platform_account(engine, "admin_b")

    def preparar(equipe_primeiro: bool):
        igreja = _igreja(engine)
        ana, bia = _administrador(engine, igreja), _administrador(engine, igreja)
        pedidos = [
            _tela_da_equipe(http, ana, gestao, bia),
            lambda: http.delete(f"/admin/igrejas/{igreja}/admins/{ana['id']}", headers=_auth("admin_b")),
        ]
        return (*(pedidos if equipe_primeiro else reversed(pedidos)), igreja)

    for equipe_primeiro in (True, False):
        for um, dois, igreja in _encontros(engine, lambda p=equipe_primeiro: preparar(p)):
            assert sorted([um.is_success, dois.is_success]) == [False, True], _status(um, dois)
            assert 409 in (um.status_code, dois.status_code), _status(um, dois)
            assert _administradores_ativos(engine, igreja) == 1


@pytest.mark.parametrize("gestao", ACESSO)
def test_excluir_a_igreja_e_mudar_um_acesso_nao_se_cruzam(engine, http, gestao):  # noqa: F811
    """A exclusão trava a igreja e depois as pessoas, ao contrário das outras telas."""

    def preparar():
        igreja = _igreja(engine)
        conta = _conta(engine, igreja, "pastor", pessoa=_pessoa(engine, igreja))
        return (_tela_da_equipe(http, _administrador(engine, igreja), gestao, conta),
                lambda: _delete(engine, igreja, None), igreja)

    def excluida(igreja) -> bool:
        return _executar(engine, "select count(*) from igrejas where id = :i", i=igreja) == [(0,)]

    for acesso, _, igreja in _encontros(engine, preparar):
        assert _status(acesso) == [(200, "")]
        assert excluida(igreja)

    acesso, excluir, igreja = preparar()
    acesso, exclusao = _Call(acesso), _Call(excluir)
    with _parada(engine, lambda comandos: True) as (parou, siga):  # só com a igreja travada
        exclusao.start()
        assert parou.wait(WAIT)
        acesso.start()
        _await_waiters(engine, 1, ROW)
        siga.set()
        exclusao.outcome()
    assert acesso.outcome().status_code == 409, acesso.result.text
    assert excluida(igreja)


# --------------------------------------------------------------------------
# Choque que nenhuma ordem de travas evita
# --------------------------------------------------------------------------
@pytest.mark.parametrize("gravacao", [
    *ACESSO, "salvar_celula", "aprovar_multiplicacao", "atribuir", "retificar"])
def test_choque_de_travas_pede_para_tentar_de_novo(engine, http, monkeypatch, gravacao):  # noqa: F811
    """A equipe e a célula travam a ficha e depois a conta; Responsabilidades, a conta e depois a ficha.

    O outro lado trava as mesmas duas linhas ao contrário. Quem o banco derruba não grava
    nada e recebe um recado, não um erro 500.
    """
    monkeypatch.setattr(get_settings(), "responsabilidades_escrita_enabled", True)
    igreja = _igreja(engine)
    pessoa = _pessoa(engine, igreja)
    conta = _conta(engine, igreja, "pastor", pessoa=pessoa)
    ficha, acesso = ("pessoas", pessoa), ("app_users", conta["id"])
    do_outro = acesso, ficha
    if gravacao in ACESSO:
        pedido = _tela_da_equipe(http, _administrador(engine, igreja), gravacao, conta)
    elif gravacao == "salvar_celula":
        pedido = _salvar_celula(engine, http, _administrador(engine, igreja), pessoa)
    elif gravacao == "aprovar_multiplicacao":
        pedido = _aprovar_multiplicacao(engine, http, _administrador(engine, igreja), igreja,
                                        _pessoa(engine, igreja), novo_lider=pessoa)
    else:
        do_outro = ficha, acesso
        errado = None
        if gravacao == "retificar":
            errado = _tela_de_responsabilidades(http, conta, _pessoa(engine, igreja))().json()["id"]
        pedido = _tela_de_responsabilidades(http, conta, pessoa, errado)

    def retrato() -> list:
        return [_executar(engine, f"select t::text from {tabela} t order by 1")
                for tabela in ("app_users", "user_roles", "responsabilidades_setor",
                               "celulas", "celula_membro", "celula_solicitacao")]

    antes = retrato()
    chamada, outro = _Call(pedido), _Holder(engine)
    try:
        outro.run("set local deadlock_timeout = '60s'")  # quem desiste é a tela
        for vez, (tabela, linha) in enumerate(do_outro):
            if vez:
                chamada.start()
                _await_waiters(engine, 1, ROW)
            outro.run(f"select id from {tabela} where id = :id for no key update", id=linha)
        resposta = chamada.outcome()
    finally:
        outro.release()
    assert (resposta.status_code, resposta.json()) == (409, {"detail": OUTRA_ALTERACAO})
    assert retrato() == antes
    assert pedido().status_code < 300
