"""CAP58c E5 em PostgreSQL 17: registrar decisão pelo app inteiro, com travas reais.

Opt-in via ``RLS_TEST_DATABASE_URL`` (guard D5.1 de ``conftest_rls``). Usa o
laboratório da E3: cadeia do espelho do CI e um proprietário próprio, NOSUPERUSER,
com e sem BYPASSRLS. O app é o de ``create_app`` com autenticação, papéis e RLS
reais; só o verificador de token do Clerk é um dublê. As disputas usam barreiras
determinísticas: uma trava segurada pelo teste e a espera observada em
``pg_stat_activity`` antes de soltar. Dados fictícios.
"""
from __future__ import annotations

import json
import logging
import threading
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from itertools import product

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, text
from sqlalchemy.orm import Session, sessionmaker

from app.db.session import get_db
from app.main import create_app
from app.routers.cell_requests import _require_requests_enabled
from app.services import enviar_detalhe as leitura
from app.services.clerk import get_clerk_client
from app.services.tenant_deletion import TenantDeletionActor, delete_tenant_locally
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_cap07a_responsabilidades_pg17 import _TokenClerk
from tests.test_cap20_u1_pg17_concorrencia import ROW, WAIT, _await_waiters, _Call, _Holder
from tests.test_cap58c_persistencia_pg17 import (  # noqa: F401 - fixtures reutilizadas
    _contagem,
    _inserir,
    _pessoa,
    _tenant,
    lab,
    lab_sem_bypassrls,
)

pytestmark = pytest.mark.rls_integration

MOTIVO = "Motivo fictício que não pode vazar"
SEM_LEGADO = (
    "Não há aptidão legada vigente para reconhecer. Atualize a página e confira o histórico."
)
PESSOA_FORA = "Pessoa arquivada ou CSIM não pode receber avaliação"
MESMO_ID = (
    "Esta decisão já foi registrada com outro conteúdo. Atualize a página e confira o histórico."
)
CHEGOU_OUTRA = (
    "Outra decisão sobre esta pessoa acabou de ser registrada. "
    "Atualize a página e confira o histórico antes de registrar de novo."
)
OUTRA_ALTERACAO = "Outra alteração estava em andamento. Tente de novo."


# --------------------------------------------------------------------------
# App, igreja e pedidos
# --------------------------------------------------------------------------
@contextmanager
def _app(laboratorio: dict) -> Iterator[TestClient]:
    """O app de produção sobre o login do proprietário, como no Supabase."""
    sessoes = sessionmaker(
        bind=laboratorio["app"], autoflush=False, expire_on_commit=False, future=True
    )

    def _db():
        with sessoes() as db:
            yield db

    api = create_app()
    api.dependency_overrides[get_db] = _db
    api.dependency_overrides[get_clerk_client] = lambda: _TokenClerk()
    yield TestClient(api)


@pytest.fixture(scope="module")
def http(lab) -> Iterator[TestClient]:  # noqa: F811
    with _app(lab) as cliente:
        yield cliente


def _executar(laboratorio: dict, sql: str, **params) -> None:
    with laboratorio["admin"].begin() as conn:
        conn.execute(
            text(sql), {k: str(v) if isinstance(v, uuid.UUID) else v for k, v in params.items()}
        )


def _igreja(laboratorio: dict, *, apto_lider: bool = False) -> dict:
    """Igreja com administrador, pastor e líder vinculados e uma pessoa a avaliar."""
    c: dict = {"igreja": uuid.uuid4()}
    _executar(laboratorio, "insert into igrejas(id, nome) values (:i, :n)",
              i=c["igreja"], n=f"Igreja Fictícia {c['igreja'].hex[:8]}")
    c["pessoa"] = _alvo(laboratorio, c, apto_lider=apto_lider)
    for papel in ("admin", "pastor", "lider_celula"):
        usuario = uuid.uuid4()
        c[papel] = {
            "id": usuario, "sub": f"clerk-e5-{usuario.hex}",
            "pessoa": _pessoa(laboratorio, c["igreja"]),
        }
        _executar(
            laboratorio,
            "update pessoas set nome = :n where id = :p", n=f"Fictício {papel}",
            p=c[papel]["pessoa"],
        )
        _executar(
            laboratorio,
            "insert into app_users(id, igreja_id, clerk_user_id, nome, email, status, pessoa_id) "
            "values (:u, :i, :s, 'Usuário Fictício', :e, 'ativo', :p)",
            u=usuario, i=c["igreja"], s=c[papel]["sub"], e=f"{usuario.hex}@example.invalid",
            p=c[papel]["pessoa"],
        )
        _executar(
            laboratorio,
            "insert into user_roles(igreja_id, user_id, papel) values (:i, :u, :r)",
            i=c["igreja"], u=usuario, r=papel,
        )
    return c


def _alvo(laboratorio: dict, c: dict, *, apto_lider: bool = False) -> uuid.UUID:
    pessoa = _pessoa(laboratorio, c["igreja"])
    _executar(laboratorio, "update pessoas set apto_lider = :a where id = :p",
              a=apto_lider, p=pessoa)
    return pessoa


def _historico(laboratorio: dict, c: dict, pessoa: uuid.UUID, *decisoes) -> None:
    cadastro = {**c, "pessoa": pessoa, "autor": c["admin"]["id"]}
    for decisao, origem in decisoes:
        with _tenant(laboratorio, c["igreja"]) as db:
            _inserir(db, cadastro, decisao=decisao, origem=origem)


def _cabecalho(quem: dict) -> dict:
    return {"Authorization": f"Bearer {quem['sub']}"}


def _url(pessoa: uuid.UUID) -> str:
    return f"/enviar/pessoas/{pessoa}/avaliacoes"


def _corpo(decisao: str = "nao_apto", origem: str = "avaliacao", **extra) -> dict:
    return {"id": str(uuid.uuid4()), "decisao": decisao, "origem": origem,
            "motivo": MOTIVO, **extra}


def _registrar(http, quem: dict, pessoa: uuid.UUID, corpo: dict | None = None):
    return http.post(_url(pessoa), json=corpo or _corpo(), headers=_cabecalho(quem))


def _ler(http, quem: dict, pessoa: uuid.UUID) -> dict:
    resposta = http.get(_url(pessoa), headers=_cabecalho(quem))
    assert resposta.status_code == 200, resposta.text
    return resposta.json()


def _recusa(resposta, status: int, detail: str) -> None:
    assert (resposta.status_code, resposta.json()) == (status, {"detail": detail})


def _retrato(laboratorio: dict, tabela: str, igreja: uuid.UUID) -> str:
    """As linhas da igreja como texto, lidas pelo superusuário."""
    with laboratorio["admin"].connect() as conn:
        return conn.scalar(
            text(f"select string_agg(t::text, '|' order by t::text) from public.{tabela} t "
                 "where igreja_id = :i"), {"i": str(igreja)},
        )


# --------------------------------------------------------------------------
# Registrar, reler e corrigir
# --------------------------------------------------------------------------
def test_registrar_reler_e_corrigir_sem_tocar_na_pessoa(lab, http):  # noqa: F811
    c = _igreja(lab, apto_lider=True)
    antes = {t: _retrato(lab, t, c["igreja"]) for t in ("pessoas", "app_users", "user_roles")}
    vazio = _ler(http, c["pastor"], c["pessoa"])
    assert vazio["decisoes"] == [] and vazio["decisao_vigente"] is None
    assert vazio["escrita"]["opcoes"] == ["nao_apto", "reconhecer_legado"]

    primeira = _registrar(http, c["pastor"], c["pessoa"])
    assert primeira.status_code == 201, primeira.text
    assert primeira.json()["autor"] == {"id": str(c["pastor"]["id"]), "nome": "Fictício pastor"}
    linha = _retrato(lab, "enviar_avaliacoes", c["igreja"])
    relido = _ler(http, c["admin"], c["pessoa"])
    assert relido["decisoes"] == [primeira.json()]
    assert relido["escrita"]["opcoes"] == ["nao_apto", "retificar_para_confirmacao"]

    correcao = _registrar(http, c["admin"], c["pessoa"], _corpo(
        "apto", "legado", retifica_avaliacao_id=relido["decisao_vigente"]["id"],
    ))
    assert correcao.status_code == 201, correcao.text
    corrigido = _ler(http, c["pastor"], c["pessoa"])
    assert corrigido["decisoes"] == [correcao.json(), primeira.json()]
    assert corrigido["decisoes"][0]["retifica_avaliacao_id"] == primeira.json()["id"]
    assert corrigido["escrita"]["opcoes"] == ["nao_apto", "reconhecer_legado"]
    # A decisão corrigida continua igual, e só entraram linhas de Enviar.
    assert linha in _retrato(lab, "enviar_avaliacoes", c["igreja"]).split("|")
    assert _contagem(lab, c["pessoa"]) == (2, 2)
    assert {t: _retrato(lab, t, c["igreja"]) for t in antes} == antes


ESTADOS = ("livre", "arquivada", "csim", "sem_vinculo", "a_propria", "autor_de_solicitacao")
HISTORICOS = (
    (), (("nao_apto", "avaliacao"),), (("apto", "legado"),),
    (("apto", "legado"), ("nao_apto", "avaliacao")),
)


@pytest.mark.parametrize("estado", ESTADOS)
def test_a_leitura_oferece_exatamente_o_que_o_registro_aceita(lab, http, estado):  # noqa: F811
    c = _igreja(lab)
    if estado == "sem_vinculo":
        _executar(lab, "update app_users set pessoa_id = null where id = :u", u=c["pastor"]["id"])

    def preparar(apto_lider, historico) -> uuid.UUID:
        pessoa = _alvo(lab, c, apto_lider=apto_lider)
        _historico(lab, c, pessoa, *historico)
        if estado == "arquivada":
            _executar(lab, "update pessoas set arquivada_em = now() where id = :p", p=pessoa)
        elif estado == "csim":
            _executar(lab, "update pessoas set sem_interesse = true where id = :p", p=pessoa)
        elif estado == "a_propria":
            _executar(lab, "update app_users set pessoa_id = :p where id = :u",
                      p=pessoa, u=c["pastor"]["id"])
        elif estado == "autor_de_solicitacao":
            _solicitacao(lab, c, solicitante=c["pastor"]["pessoa"], pessoa_id=pessoa)
        return pessoa

    for apto_lider, historico in product((False, True), HISTORICOS):
        oferecidas, aceitas = set(), set()
        for opcao in ("nao_apto", "reconhecer_legado", "retificar_para_confirmacao"):
            # Uma pessoa por tentativa: o histórico é imutável.
            pessoa = preparar(apto_lider, historico)
            detalhe = _ler(http, c["pastor"], pessoa)
            oferecidas = set(detalhe["escrita"]["opcoes"])
            corpo = _corpo() if opcao == "nao_apto" else _corpo("apto", "legado")
            if opcao == "retificar_para_confirmacao":
                vigente = detalhe["decisao_vigente"]
                if vigente is None or vigente["tipo"] != "nao_apto_no_momento":
                    continue
                corpo["retifica_avaliacao_id"] = vigente["id"]
            resposta = _registrar(http, c["pastor"], pessoa, corpo)
            assert resposta.status_code in {201, 403, 422}, resposta.text
            entrou = resposta.status_code == 201
            assert _contagem(lab, pessoa) == (len(historico) + entrou,) * 2
            if entrou:
                aceitas.add(opcao)
        assert aceitas == oferecidas, (estado, apto_lider, historico)
        assert bool(aceitas) == (estado == "livre")


def _solicitacao(laboratorio, c, *, solicitante, pessoa_id=None, novo_lider=None,
                 status="aguardando") -> None:
    celula = uuid.uuid4()
    _executar(laboratorio,
              "insert into celulas(id, igreja_id, nome, cobertura_espiritual) "
              "values (:c, :i, 'Célula Fictícia', 'Fictícia')", c=celula, i=c["igreja"])
    _executar(
        laboratorio,
        "insert into celula_solicitacao"
        "(igreja_id, celula_id, solicitante_id, pessoa_id, tipo, status, payload_proposto) "
        "values (:i, :c, :s, :p, :tipo, :status, jsonb_build_object('novo_lider_id', :n))",
        i=c["igreja"], c=celula, s=solicitante, p=pessoa_id, status=status,
        n=str(novo_lider) if novo_lider else None,
        tipo="transferir_membro" if pessoa_id else "multiplicacao",
    )


@pytest.mark.parametrize(
    ("alvo", "autor", "status", "fecha"),
    [
        ("pessoa_id", "pastor", "aguardando", True),
        ("pessoa_id", "pastor", "ajuste_solicitado", True),
        ("novo_lider", "pastor", "aguardando", True),
        ("pessoa_id", "pastor", "aprovada", False),
        ("pessoa_id", "pastor", "rejeitada", False),
        ("pessoa_id", "pastor", "cancelada", False),
        ("pessoa_id", "admin", "aguardando", False),
        ("novo_lider", "admin", "aguardando", False),
    ],
)
def test_quem_pediu_uma_mudanca_em_aberto_nao_decide_sobre_a_pessoa(
    lab, http, alvo, autor, status, fecha  # noqa: F811
):
    c = _igreja(lab)
    _solicitacao(lab, c, solicitante=c[autor]["pessoa"], status=status, **{alvo: c["pessoa"]})
    escrita = _ler(http, c["pastor"], c["pessoa"])["escrita"]
    resposta = _registrar(http, c["pastor"], c["pessoa"])
    if fecha:
        assert escrita["motivo"] == "autor_de_solicitacao_pendente"
        _recusa(resposta, 403, "Autor da solicitação não pode decidir")
    else:
        assert escrita["estado"] == "habilitada" and resposta.status_code == 201
    # A checagem só lê: a solicitação continua como estava.
    with lab["admin"].connect() as conn:
        assert conn.scalar(text("select status from celula_solicitacao where igreja_id = :i"),
                           {"i": str(c["igreja"])}) == status


# --------------------------------------------------------------------------
# Isolamento e acesso
# --------------------------------------------------------------------------
def test_outra_igreja_nao_ve_nao_corrige_e_nao_descobre(lab, http):  # noqa: F811
    a, b = _igreja(lab, apto_lider=True), _igreja(lab, apto_lider=True)
    de_b = _registrar(http, b["pastor"], b["pessoa"]).json()
    retrato_b = _retrato(lab, "enviar_avaliacoes", b["igreja"])

    for pessoa in (b["pessoa"], uuid.uuid4()):
        _recusa(http.get(_url(pessoa), headers=_cabecalho(a["admin"])), 404,
                "Pessoa não encontrada")
        _recusa(_registrar(http, a["admin"], pessoa), 404, "Pessoa não encontrada")
    outra_de_a = _alvo(lab, a)
    de_outra = _registrar(http, a["admin"], outra_de_a).json()
    for vinculo in (de_b["id"], de_outra["id"], str(uuid.uuid4())):
        _recusa(_registrar(http, a["admin"], a["pessoa"], _corpo(retifica_avaliacao_id=vinculo)),
                404, "Decisão não encontrada")
    # Identificador já usado: mesma resposta para outra pessoa e outra igreja.
    for usado in (de_b["id"], de_outra["id"]):
        _recusa(_registrar(http, a["admin"], a["pessoa"], _corpo(id=usado)), 409, MESMO_ID)
    assert _contagem(lab, a["pessoa"]) == (0, 0)
    assert _retrato(lab, "enviar_avaliacoes", b["igreja"]) == retrato_b


def test_so_a_central_ativa_le_e_registra(lab, http):  # noqa: F811
    c = _igreja(lab)
    restrita = "Ação restrita à Central de Células"
    indisponivel = "Acesso à coordenação indisponível"
    for quem, preparo, texto in (
        (c["lider_celula"], None, restrita),
        (c["admin"], "update app_users set status = 'convidado' where id = :u", indisponivel),
        (c["pastor"], "delete from user_roles where user_id = :u", restrita),
    ):
        if preparo:
            _executar(lab, preparo, u=quem["id"])
        _recusa(http.get(_url(c["pessoa"]), headers=_cabecalho(quem)), 403, texto)
        _recusa(_registrar(http, quem, c["pessoa"]), 403, texto)
    assert _contagem(lab, c["pessoa"]) == (0, 0)


def test_dono_sem_bypassrls_nao_grava_e_nao_mostra_o_motivo(
    lab_sem_bypassrls, caplog, capfd  # noqa: F811
):
    """Se o perfil do banco publicado fosse outro, o registro falharia fechado."""
    c = _igreja(lab_sem_bypassrls)
    with _app(lab_sem_bypassrls) as http, caplog.at_level(logging.DEBUG):
        resposta = _registrar(http, c["pastor"], c["pessoa"])
        _recusa(resposta, 503,
                "Não foi possível registrar a decisão agora. Tente de novo em instantes.")
        assert _ler(http, c["pastor"], c["pessoa"])["decisoes"] == []
    assert _contagem(lab_sem_bypassrls, c["pessoa"]) == (0, 0)
    saida = capfd.readouterr()
    assert MOTIVO not in caplog.text + saida.out + saida.err


# --------------------------------------------------------------------------
# Repetição e duas gravações ao mesmo tempo
# --------------------------------------------------------------------------
@contextmanager
def _segurando(laboratorio: dict, sql: str, **params) -> Iterator[_Holder]:
    """Transação do teste que segura a vez; quem abre decide como termina."""
    segura = _Holder(laboratorio["admin"])
    try:
        segura.run(sql, **{k: str(v) for k, v in params.items()})
        yield segura
    finally:
        segura.release()


TRAVA_PESSOA = "select id from pessoas where id = :p for update"
TRAVA_IGREJA = "select id from igrejas where id = :i for update"


@pytest.fixture()
def espera_longa(monkeypatch):
    """O que vale depois da espera, sem correr contra o limite dela (testado à parte)."""
    com_limite = str(leitura._SQL_PESSOA_TRAVADA)
    assert com_limite.count("'300ms'") == 1
    monkeypatch.setattr(
        leitura, "_SQL_PESSOA_TRAVADA", text(com_limite.replace("'300ms'", "'60s'"))
    )


def _em_fila(laboratorio: dict, *pedidos) -> list:
    """Dispara um por vez; o seguinte só parte com o anterior já esperando."""
    chamadas = []
    for posicao, pedido in enumerate(pedidos, start=1):
        chamadas.append(_Call(pedido))
        chamadas[-1].start()
        _await_waiters(laboratorio["admin"], posicao, ROW)
    return chamadas


def test_repetir_o_mesmo_pedido_nao_duplica(lab, http):  # noqa: F811
    c = _igreja(lab)
    corpo = _corpo()
    primeira, segunda = (_registrar(http, c["pastor"], c["pessoa"], corpo) for _ in range(2))
    assert primeira.status_code == segunda.status_code == 201
    assert primeira.json() == segunda.json()
    _recusa(_registrar(http, c["pastor"], c["pessoa"], {**corpo, "motivo": "Outro"}),
            409, MESMO_ID)
    _recusa(_registrar(http, c["admin"], c["pessoa"], corpo), 409, MESMO_ID)
    assert _contagem(lab, c["pessoa"]) == (1, 1)


@pytest.mark.usefixtures("espera_longa")
def test_dois_ao_mesmo_tempo_um_grava_e_o_outro_e_avisado(lab, http):  # noqa: F811
    c = _igreja(lab, apto_lider=True)
    corpo_admin = _corpo("apto", "legado")
    with _segurando(lab, TRAVA_PESSOA, p=c["pessoa"]) as vez:
        chamadas = _em_fila(
            lab,
            lambda: _registrar(http, c["pastor"], c["pessoa"], _corpo("apto", "legado")),
            lambda: _registrar(http, c["admin"], c["pessoa"], corpo_admin),
        )
        vez.release()
        primeiro, segundo = (chamada.outcome() for chamada in chamadas)
    assert primeiro.status_code == 201, primeiro.text
    _recusa(segundo, 409, CHEGOU_OUTRA)
    assert _contagem(lab, c["pessoa"]) == (1, 1)
    # Avisado, o mesmo pedido repetido é uma escolha consciente e entra.
    assert _registrar(http, c["admin"], c["pessoa"], corpo_admin).status_code == 201
    assert _contagem(lab, c["pessoa"]) == (2, 2)


@pytest.mark.usefixtures("espera_longa")
@pytest.mark.parametrize("primeiro_confirma", [True, False])
def test_se_o_primeiro_desiste_o_segundo_grava(lab, http, primeiro_confirma):  # noqa: F811
    c = _igreja(lab)
    with _segurando(lab, TRAVA_PESSOA, p=c["pessoa"]) as outro:
        outro.run(
            "insert into enviar_avaliacoes"
            "(id, igreja_id, pessoa_id, autor_id, decisao, origem, motivo) "
            "values (:id, :i, :p, :u, 'nao_apto', 'avaliacao', 'Outra decisão fictícia')",
            id=str(uuid.uuid4()), i=str(c["igreja"]), p=str(c["pessoa"]), u=str(c["admin"]["id"]),
        )
        [chamada] = _em_fila(lab, lambda: _registrar(http, c["pastor"], c["pessoa"]))
        outro.release(commit=primeiro_confirma)
        resposta = chamada.outcome()
    if primeiro_confirma:
        _recusa(resposta, 409, CHEGOU_OUTRA)
    else:
        assert resposta.status_code == 201, resposta.text
    assert _contagem(lab, c["pessoa"]) == (1, 1)


@pytest.mark.usefixtures("espera_longa")
def test_clique_duplo_simultaneo_grava_uma_vez_e_responde_igual(lab, http):  # noqa: F811
    c = _igreja(lab)
    corpo = _corpo()
    with _segurando(lab, TRAVA_PESSOA, p=c["pessoa"]) as vez:
        chamadas = _em_fila(
            lab, *[lambda: _registrar(http, c["pastor"], c["pessoa"], corpo)] * 2
        )
        vez.release()
        primeira, segunda = (chamada.outcome() for chamada in chamadas)
    assert (primeira.status_code, segunda.status_code) == (201, 201), segunda.text
    assert primeira.json() == segunda.json()
    assert _contagem(lab, c["pessoa"]) == (1, 1)


def test_pessoas_diferentes_e_leituras_nao_esperam(lab, http):  # noqa: F811
    c = _igreja(lab)
    outra = _alvo(lab, c)
    with _segurando(lab, TRAVA_PESSOA, p=c["pessoa"]):
        for pedido, status in (
            (lambda: _registrar(http, c["pastor"], outra), 201),
            (lambda: http.get(_url(c["pessoa"]), headers=_cabecalho(c["pastor"])), 200),
        ):
            chamada = _Call(pedido)
            chamada.start()
            assert chamada.outcome().status_code == status


@pytest.mark.usefixtures("espera_longa")
@pytest.mark.parametrize(
    ("mudanca", "corpo", "texto"),
    [
        ("apto_lider = false", _corpo("apto", "legado"), SEM_LEGADO),
        ("arquivada_em = now()", _corpo(), PESSOA_FORA),
        ("sem_interesse = true", _corpo(), PESSOA_FORA),
    ],
)
def test_vale_o_estado_da_pessoa_depois_da_espera(lab, http, mudanca, corpo, texto):  # noqa: F811
    c = _igreja(lab, apto_lider=True)
    with _segurando(
        lab, f"update pessoas set {mudanca} where id = :p", p=c["pessoa"]
    ) as cadastro:
        [chamada] = _em_fila(lab, lambda: _registrar(http, c["pastor"], c["pessoa"], corpo))
        cadastro.release(commit=True)
        _recusa(chamada.outcome(), 422, texto)
    assert _contagem(lab, c["pessoa"]) == (0, 0)


@pytest.mark.parametrize("confirma", [True, False])
@pytest.mark.parametrize(
    "retirada",
    ["update app_users set status = 'revogado' where id = :u",
     "delete from user_roles where user_id = :u"],
)
def test_acesso_retirado_durante_o_pedido_vale(lab, http, retirada, confirma):  # noqa: F811
    """Equipe trava a igreja antes da conta, e é na igreja que o registro espera."""
    c = _igreja(lab)
    with _segurando(lab, TRAVA_IGREJA, i=c["igreja"]) as equipe:
        equipe.run(retirada, u=str(c["pastor"]["id"]))
        [chamada] = _em_fila(lab, lambda: _registrar(http, c["pastor"], c["pessoa"]))
        equipe.release(commit=confirma)
        resposta = chamada.outcome()
    if confirma:
        _recusa(resposta, 403, "Acesso à coordenação indisponível")
    else:
        assert resposta.status_code == 201, resposta.text
    assert _contagem(lab, c["pessoa"]) == ((0, 0) if confirma else (1, 1))


@pytest.mark.usefixtures("espera_longa")
def test_choque_de_travas_pede_para_tentar_de_novo(lab, http):  # noqa: F811
    """O pedido trava a conta e espera a ficha; o teste faz o contrário."""
    c = _igreja(lab)
    corpo = _corpo()
    with _segurando(lab, TRAVA_PESSOA, p=c["pessoa"]) as rival:
        rival.run("set local deadlock_timeout = '60s'")  # quem desiste é o pedido
        [chamada] = _em_fila(lab, lambda: _registrar(http, c["pastor"], c["pessoa"], corpo))
        rival.run("select id from app_users where id = :u for update", u=str(c["pastor"]["id"]))
        _recusa(chamada.outcome(), 409, OUTRA_ALTERACAO)
    assert _contagem(lab, c["pessoa"]) == (0, 0)
    assert _registrar(http, c["pastor"], c["pessoa"], corpo).status_code == 201


# --------------------------------------------------------------------------
# Outra tela ao mesmo tempo: ela conclui; quem desiste é o registro
# --------------------------------------------------------------------------
@contextmanager
def _ouvindo(laboratorio: dict, evento: str, ouvir) -> Iterator[None]:
    event.listen(laboratorio["app"], evento, ouvir)
    try:
        yield
    finally:
        event.remove(laboratorio["app"], evento, ouvir)


@contextmanager
def _parada_depois_de(laboratorio: dict, trava: str) -> Iterator[tuple]:
    """Quem pegar essa trava para ali, com ela na mão, até o teste mandar seguir."""
    pegou, siga = threading.Event(), threading.Event()

    def parar(_conexao, _cursor, comando, *_resto):
        if trava in comando and not pegou.is_set():
            pegou.set()
            siga.wait(WAIT)

    with _ouvindo(laboratorio, "after_cursor_execute", parar):
        try:
            yield pegou, siga
        finally:
            siga.set()


@pytest.mark.parametrize(
    ("caminho", "corpo", "ficou", "recusa"),
    [
        ("", {"aptoLider": False}, "not apto_lider", SEM_LEGADO),
        ("", {"nome": "Nome Corrigido"}, "nome = 'Nome Corrigido'", None),
        ("/archive", {"motivo": "Motivo fictício"}, "arquivada_em is not null", PESSOA_FORA),
    ],
    ids=["retirar_indicacao", "editar", "arquivar"],
)
def test_outra_tela_na_mesma_ficha_sempre_conclui(lab, http, caminho, corpo, ficou, recusa):  # noqa: F811
    """A outra tela chega com o registro no meio: antes e depois de ele pegar a ficha.

    Só com a igreja na mão o registro não segura ninguém: a tela conclui na hora e ele
    decide sobre a ficha já mudada.
    """

    def disputar(c: dict, trava: str, espera: bool) -> list:
        registro = _Call(
            lambda: _registrar(http, c["pastor"], c["pessoa"], _corpo("apto", "legado"))
        )
        tela = _Call(lambda: http.request(
            "POST" if caminho else "PATCH", f"/contacts/{c['pessoa']}{caminho}",
            json=corpo, headers=_cabecalho(c["admin"]),
        ))
        with _parada_depois_de(lab, trava) as (pegou, siga):
            registro.start()
            assert pegou.wait(WAIT)
            tela.start()
            if espera:
                _await_waiters(lab["admin"], 1, ROW)
            else:
                tela.outcome()
            siga.set()
            return [tela.outcome(), registro.outcome()]

    for trava, com_a_ficha in (("for key share", False), ("for update of p", True)):
        c = _igreja(lab, apto_lider=True)
        tela, registro = disputar(c, trava, espera=com_a_ficha)
        assert tela.status_code == 200, tela.text
        gravou = com_a_ficha or recusa is None
        if gravou:
            assert registro.status_code == 201, registro.text
        else:
            _recusa(registro, 422, recusa)
        assert _contagem(lab, c["pessoa"]) == (gravou, gravou)
        with lab["admin"].connect() as conn:
            assert conn.scalar(text(f"select {ficou} from pessoas where id = :p"),
                               {"p": str(c["pessoa"])})


def test_ficha_presa_nao_prende_o_registro_nem_as_outras_fichas(lab, http):  # noqa: F811
    c = _igreja(lab)
    outra = _alvo(lab, c)
    registro = _Call(lambda: _registrar(http, c["pastor"], c["pessoa"]))
    edicao = _Call(lambda: http.patch(
        f"/contacts/{outra}", json={"nome": "Nome Corrigido"}, headers=_cabecalho(c["admin"])
    ))
    with (
        _segurando(lab, TRAVA_PESSOA, p=c["pessoa"]),  # presa até o fim do teste
        _parada_depois_de(lab, "for key share") as (pegou, siga),
    ):
        registro.start()
        assert pegou.wait(WAIT)
        edicao.start()
        assert edicao.outcome().status_code == 200, edicao.result.text
        assert registro.is_alive()  # ainda parado, com a igreja na mão
        inicio = time.monotonic()
        siga.set()
        _recusa(registro.outcome(), 409, OUTRA_ALTERACAO)
        assert time.monotonic() - inicio < 1
    assert _contagem(lab, c["pessoa"]) == (0, 0)


def test_gravacao_que_espera_conclui_sem_levar_o_motivo_ao_log_do_banco(lab, http):  # noqa: F811
    """O PostgreSQL copia para o log dele o comando que dá erro, e este leva o motivo."""
    c = _igreja(lab)
    com_erro: list[str] = []
    with (
        _ouvindo(lab, "handle_error", lambda erro: com_erro.append(erro.statement)),
        _segurando(lab, "lock table enviar_eventos in access exclusive mode") as eventos,
    ):
        registro = _Call(lambda: _registrar(http, c["pastor"], c["pessoa"]))
        registro.start()
        _await_waiters(lab["admin"], 1, ("relation",))
        time.sleep(0.6)  # o dobro do limite de espera da ficha
        eventos.release()
        assert registro.outcome().status_code == 201, registro.result.text
    assert com_erro == []
    assert _contagem(lab, c["pessoa"]) == (1, 1)


def test_aprovar_multiplicacao_conclui_se_o_novo_lider_registra_na_hora(
    lab, http, monkeypatch  # noqa: F811
):
    """A aprovação segura a conta do novo líder e só depois grava nas fichas dos membros."""
    monkeypatch.setitem(http.app.dependency_overrides, _require_requests_enabled, lambda: None)
    c = _igreja(lab)
    celula, pedido, membro = uuid.uuid4(), uuid.uuid4(), _alvo(lab, c)
    lider, novo_lider = c["lider_celula"]["pessoa"], c["pastor"]["pessoa"]
    _executar(lab, "update pessoas set apto_lider = true where id = :p", p=novo_lider)
    _executar(lab, "insert into celulas(id, igreja_id, nome, cobertura_espiritual, lider_id) "
              "values (:c, :i, 'Célula Fictícia', 'Fictícia', :l)",
              c=celula, i=c["igreja"], l=lider)
    _executar(lab, "insert into celula_membro(igreja_id, celula_id, pessoa_id, papel) "
              "values (:i, :c, :p, 'membro')", i=c["igreja"], c=celula, p=membro)
    _executar(
        lab,
        "insert into celula_solicitacao"
        "(id, igreja_id, celula_id, solicitante_id, tipo, status, payload_proposto) "
        "values (:s, :i, :c, :l, 'multiplicacao', 'aguardando', cast(:proposta as jsonb))",
        s=pedido, i=c["igreja"], c=celula, l=lider,
        proposta=json.dumps({
            "nome_nova_celula": "Célula Nova Fictícia", "novo_lider_id": str(novo_lider),
            "membros_transferidos_ids": [str(membro)], "idempotency_key": str(pedido),
        }),
    )
    aprovacao = _Call(lambda: http.post(
        f"/cell-requests/{pedido}/approve", json={}, headers=_cabecalho(c["admin"])
    ))
    registro = _Call(lambda: _registrar(http, c["pastor"], c["pessoa"]))
    with _parada_depois_de(lab, "FOR UPDATE OF app_users") as (pegou, siga):
        aprovacao.start()
        assert pegou.wait(WAIT)
        registro.start()
        # Responde com a aprovação ainda parada: não esperou com a igreja na mão.
        _recusa(registro.outcome(), 409, OUTRA_ALTERACAO)
        siga.set()
        assert aprovacao.outcome().status_code == 200, aprovacao.result.text
    assert _contagem(lab, c["pessoa"]) == (0, 0)


# --------------------------------------------------------------------------
# Exclusão da igreja
# --------------------------------------------------------------------------
def test_excluir_a_igreja_leva_as_decisoes_e_poupa_as_outras(lab, http):  # noqa: F811
    saindo, fica = _igreja(lab, apto_lider=True), _igreja(lab)
    errada = _registrar(http, saindo["admin"], saindo["pessoa"]).json()
    assert _registrar(http, saindo["pastor"], saindo["pessoa"], _corpo(
        "apto", "legado", retifica_avaliacao_id=errada["id"],
    )).status_code == 201
    assert _registrar(http, fica["pastor"], fica["pessoa"]).status_code == 201
    retrato = _retrato(lab, "enviar_avaliacoes", fica["igreja"])
    # A autora também é da plataforma: a conta fica, sem igreja.
    _executar(lab, "insert into platform_admins(id, app_user_id, email) "
              "values (:i, :u, 'plataforma@example.invalid')",
              i=uuid.uuid4(), u=saindo["admin"]["id"])

    with Session(lab["admin"], future=True) as db:
        assert delete_tenant_locally(
            db, saindo["igreja"], TenantDeletionActor(None, "teste@example.invalid")
        ).deleted_now
        # Um registro que chega no meio da exclusão espera e é recusado.
        [chamada] = _em_fila(lab, lambda: _registrar(http, saindo["pastor"], saindo["pessoa"]))
        db.commit()
        _recusa(chamada.outcome(), 403, "Acesso à coordenação indisponível")

    assert _contagem(lab, saindo["pessoa"]) == (0, 0)
    assert _retrato(lab, "enviar_avaliacoes", fica["igreja"]) == retrato
    with lab["admin"].connect() as conn:
        conta = conn.execute(text("select igreja_id from app_users where id = :u"),
                             {"u": str(saindo["admin"]["id"])}).one()
    assert conta[0] is None


@pytest.mark.usefixtures("espera_longa")
def test_a_exclusao_espera_o_registro_que_ja_comecou(lab, http):  # noqa: F811
    """As duas começam pela igreja. Se o registro só a tocasse na gravação, as
    travas se cruzariam ali, e o erro faria o próprio PostgreSQL anotar no log
    dele o comando com o motivo."""
    c = _igreja(lab)

    def excluir() -> bool:
        with Session(lab["admin"], future=True) as db:
            db.execute(text("set local deadlock_timeout = '60s'"))  # quem desistiria é o registro
            excluida = delete_tenant_locally(
                db, c["igreja"], TenantDeletionActor(None, "teste@example.invalid")
            ).deleted_now
            db.commit()
            return excluida

    with _segurando(lab, TRAVA_PESSOA, p=c["pessoa"]) as vez:
        registro, exclusao = _em_fila(
            lab, lambda: _registrar(http, c["pastor"], c["pessoa"]), excluir
        )
        vez.release()
        assert registro.outcome().status_code == 201, registro.result.text
        assert exclusao.outcome() is True
    assert _contagem(lab, c["pessoa"]) == (0, 0)
