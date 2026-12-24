"""CAP58c E5: POST de decisão pastoral, com dublês.

Sem banco, rede ou IdP: o banco é um dublê que responde por tenant e só guarda
depois do commit. Prova a rota, quem pode, os casos de recusa, a repetição do
mesmo pedido, a correção ligada, o aviso a quem chegou junto, que o GET oferece
exatamente o que o POST aceita e que o motivo não vaza. Trava, RLS e duas
gravações de verdade ficam em ``test_cap58c_e5_registro_pg17``.
"""
from __future__ import annotations

import logging
from datetime import timedelta
from uuid import UUID, uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.exc import OperationalError, ProgrammingError

from app.db.session import get_db
from app.deps import get_current_user
from app.services import enviar_decisoes as registro
from app.services import enviar_detalhe as leitura
from tests.test_cap58c_e4_detalhe_leitura import (
    AUTOR,
    BASE,
    IGREJA_A,
    IGREJA_B,
    PESSOA,
    PESSOA_B,
    PESSOA_DO_USUARIO,
    USUARIO,
    FakeDb,
    _decisao,
    _decisao_e2,
    _principal,
    _Result,
    _UnusableDb,
    _url,
    e2_reconhece,
)

MOTIVO = "Motivo fictício digitado agora"
CONFIRA = (
    "Esta decisão já foi registrada com outro conteúdo. Atualize a página e confira o histórico."
)
CHEGOU_OUTRA = (
    "Outra decisão sobre esta pessoa acabou de ser registrada. "
    "Atualize a página e confira o histórico antes de registrar de novo."
)


class FakeDbRegistro(FakeDb):
    """O dublê da leitura mais a gravação: a linha só fica depois do commit."""

    def __init__(self):
        super().__init__()
        self.pendentes: list[tuple[tuple[UUID, UUID], dict]] = []
        self.commits = 0
        # O que outra pessoa grava enquanto este pedido espera a vez.
        self.durante_a_espera = lambda: None
        self.falhas: dict[object, Exception] = {}
        # Identificadores já usados onde este tenant não enxerga.
        self.ids_de_fora: set[UUID] = set()

    def execute(self, stmt, params=None):
        if stmt in self.falhas:
            raise self.falhas[stmt]
        proprias = {
            leitura._SQL_CENTRAL_ATIVA_TRAVADA: self.central,
            registro._SQL_VIGENTE: self.vigente,
            leitura._SQL_PESSOA_TRAVADA: self.pessoa_travada,
            registro._SQL_GRAVAR: self.gravar,
        }
        if stmt not in proprias:
            return super().execute(stmt, params)
        self.executados.append((str(stmt), dict(params)))
        return proprias[stmt](params)

    def vigente(self, params):
        linhas = self.decisoes.get((params["t"], params["p"]), [])
        return _Result([(max(linhas, key=lambda linha: linha["ordem"])["id"],)] if linhas else [])

    def pessoa_travada(self, params):
        self.durante_a_espera()
        return self.pessoa(params)

    def gravar(self, params):
        guardadas = [linha for linhas in self.decisoes.values() for linha in linhas]
        if params["id"] in self.ids_de_fora | {linha["id"] for linha in guardadas}:
            return _Result([])
        ordem = max((linha["ordem"] for linha in guardadas), default=0) + 1
        do_banco = {
            "ordem": ordem,
            "criada_em": BASE + timedelta(minutes=ordem),
            "versao_regras": "enviar-sem-criterios-v0",
        }
        self.pendentes.append((
            (params["t"], params["p"]),
            _decisao(
                ordem, id=params["id"], decisao=params["decisao"], origem=params["origem"],
                motivo=params["motivo"], autor_id=params["u"],
                retifica_avaliacao_id=params["retifica"],
            ),
        ))
        return _Result([do_banco])

    def commit(self):
        self.commits += 1
        for chave, linha in self.pendentes:
            self.decisoes[chave] = [linha, *self.decisoes[chave]]
        self.pendentes = []


@pytest.fixture()
def db():
    return FakeDbRegistro()


@pytest.fixture()
def client_as(db):
    from app.routers.enviar import router

    def _make(*roles: str, igreja: UUID = IGREJA_A, banco=None) -> TestClient:
        api = FastAPI()
        api.include_router(router)
        api.dependency_overrides[get_current_user] = lambda: _principal(*roles, igreja=igreja)
        api.dependency_overrides[get_db] = lambda: (yield banco if banco is not None else db)
        return TestClient(api, raise_server_exceptions=False)

    return _make


def _pedido(decisao: str = "nao_apto", origem: str = "avaliacao", **extra) -> dict:
    """O corpo que o painel monta: vínculo só quando é correção."""
    return {"id": str(uuid4()), "decisao": decisao, "origem": origem, "motivo": MOTIVO, **extra}


def _confirmacao(**extra) -> dict:
    return _pedido("apto", "legado", **extra)


def _historico(db, *decisoes, apto_lider: bool | None = None) -> list[dict]:
    db.decisoes[(IGREJA_A, PESSOA)] = sorted(
        decisoes, key=lambda linha: linha["ordem"], reverse=True
    )
    if apto_lider is not None:
        db.pessoas[(IGREJA_A, PESSOA)]["apto_lider"] = apto_lider
    return db.decisoes[(IGREJA_A, PESSOA)]


def _recusado(db, resposta, status: int, detail: str) -> None:
    """Recusa com texto para a tela e sem deixar nada gravado."""
    assert (resposta.status_code, resposta.json()) == (status, {"detail": detail})
    assert db.commits == 0 and db.pendentes == []


# --- Registrar e reler --------------------------------------------------------


@pytest.mark.parametrize("papel", ["admin", "pastor"])
def test_nao_apto_e_registrado_e_aparece_na_leitura(client_as, db, papel):
    pedido = _pedido(motivo=f"  {MOTIVO}\n")
    resposta = client_as(papel).post(_url(), json=pedido)
    assert resposta.status_code == 201
    corpo = resposta.json()
    assert corpo == {
        "id": pedido["id"], "ordem": 2, "decisao": "nao_apto", "origem": "avaliacao",
        "motivo": MOTIVO, "tipo": "nao_apto_no_momento",
        "autor": {"id": str(USUARIO), "nome": "Autora Fictícia"},
        "criada_em": (BASE + timedelta(minutes=2)).isoformat(),
        "versao_regras": "enviar-sem-criterios-v0", "retifica_avaliacao_id": None,
    }
    assert _decisao_e2(corpo)
    assert db.commits == 1
    detalhe = client_as(papel).get(_url()).json()
    assert detalhe["decisoes"] == [corpo]
    assert detalhe["decisao_vigente"]["id"] == pedido["id"]
    assert e2_reconhece(detalhe)


def test_confirmar_a_indicacao_existente(client_as, db):
    _historico(db, apto_lider=True)
    resposta = client_as("pastor").post(_url(), json=_confirmacao())
    assert resposta.status_code == 201
    assert resposta.json()["tipo"] == "confirma_indicacao_administrativa"


def test_correcao_e_um_registro_novo_ligado_e_o_anterior_fica_igual(client_as, db):
    errada = _decisao(1)
    antes = dict(errada)
    _historico(db, errada, apto_lider=True)
    resposta = client_as("admin").post(
        _url(), json=_confirmacao(retifica_avaliacao_id=str(errada["id"]))
    )
    assert resposta.status_code == 201
    assert resposta.json()["retifica_avaliacao_id"] == str(errada["id"])
    nova, primeira = db.decisoes[(IGREJA_A, PESSOA)]
    assert primeira == antes and nova["retifica_avaliacao_id"] == errada["id"]
    assert e2_reconhece(client_as("admin").get(_url()).json())


def test_nao_apto_pode_corrigir_uma_confirmacao_anterior(client_as, db):
    confirmada = _decisao(1, decisao="apto", origem="legado")
    _historico(db, confirmada, apto_lider=True)
    resposta = client_as("pastor").post(
        _url(), json=_pedido(retifica_avaliacao_id=str(confirmada["id"]))
    )
    assert resposta.status_code == 201
    assert resposta.json()["retifica_avaliacao_id"] == str(confirmada["id"])


def test_registrar_nao_muda_a_pessoa_nem_a_indicacao(client_as, db):
    _historico(db, apto_lider=True)
    antes = dict(db.pessoas[(IGREJA_A, PESSOA)])
    assert client_as("pastor").post(_url(), json=_pedido()).status_code == 201
    assert db.pessoas[(IGREJA_A, PESSOA)] == antes
    gravacoes = [
        comando
        for sql, _ in db.executados
        for comando in " ".join(sql.split()).split("; ")
        if not comando.startswith(("select ", "set local lock_timeout = "))
    ]
    assert len(gravacoes) == 1 and gravacoes[0].startswith("insert into enviar_avaliacoes ")


def test_autor_e_igreja_vem_da_sessao(client_as, db):
    assert client_as("admin").post(_url(), json=_pedido()).status_code == 201
    gravado = [params for sql, params in db.executados if sql == str(registro._SQL_GRAVAR)]
    assert [(p["t"], p["p"], p["u"]) for p in gravado] == [(IGREJA_A, PESSOA, USUARIO)]


# --- Quem pode ----------------------------------------------------------------


@pytest.mark.parametrize(
    "papel", ["lider_celula", "lider_g12", "lider_consol", "lider_mult", "membro", "operador"]
)
def test_fora_da_central_recebe_403_antes_do_banco(client_as, papel):
    resposta = client_as(papel, banco=_UnusableDb()).post(_url(), json=_pedido())
    assert resposta.status_code == 403
    assert MOTIVO not in resposta.text


def test_central_revalidada_no_banco_antes_de_tudo(client_as, db):
    db.central_ativa[IGREJA_A] = False
    resposta = client_as("pastor").post(_url(), json=_pedido())
    _recusado(db, resposta, 403, "Acesso à coordenação indisponível")
    assert [sql for sql, _ in db.executados] == [str(leitura._SQL_CENTRAL_ATIVA_TRAVADA)]


@pytest.mark.parametrize(
    ("preparo", "texto"),
    [
        ({"pessoa_do_usuario": None},
         "Vincule seu usuário a um cadastro de pessoa antes de avaliar"),
        ({"pessoa_do_usuario": PESSOA}, "Não é permitido avaliar a própria aptidão"),
        ({"solicitacoes": {(PESSOA_DO_USUARIO, PESSOA)}},
         "Autor da solicitação não pode decidir"),
    ],
)
def test_sem_autoridade_sobre_a_pessoa(client_as, db, preparo, texto):
    for campo, valor in preparo.items():
        setattr(db, campo, valor)
    _recusado(db, client_as("pastor").post(_url(), json=_pedido()), 403, texto)


@pytest.mark.parametrize("estado", [{"arquivada": True}, {"csim": True}])
def test_pessoa_arquivada_ou_csim(client_as, db, estado):
    db.pessoas[(IGREJA_A, PESSOA)].update(estado)
    _recusado(
        db, client_as("admin").post(_url(), json=_pedido()), 422,
        "Pessoa arquivada ou CSIM não pode receber avaliação",
    )


def test_pessoa_de_outra_igreja_e_o_mesmo_404_de_inexistente(client_as, db):
    for pessoa in (PESSOA_B, uuid4()):
        resposta = client_as("admin").post(_url(pessoa), json=_pedido())
        _recusado(db, resposta, 404, "Pessoa não encontrada")


# --- O que não cabe -----------------------------------------------------------


@pytest.mark.parametrize("apto_lider", [False, True])
def test_apto_sem_evidencia_nunca_e_aceito(client_as, db, apto_lider):
    _historico(db, apto_lider=apto_lider)
    _recusado(
        db, client_as("admin").post(_url(), json=_pedido("apto", "avaliacao")), 422,
        "Formação pendente: exige evidências oficiais ou reconhecimento motivado do legado",
    )


SEM_LEGADO = (
    "Não há aptidão legada vigente para reconhecer. Atualize a página e confira o histórico."
)


def test_confirmar_sem_indicacao_administrativa(client_as, db):
    _recusado(db, client_as("admin").post(_url(), json=_confirmacao()), 422, SEM_LEGADO)


def test_confirmar_depois_de_nao_apto_exige_o_vinculo_com_a_vigente(client_as, db):
    antiga, vigente = _decisao(1), _decisao(2)
    _historico(db, antiga, vigente, apto_lider=True)
    for corpo in (_confirmacao(), _confirmacao(retifica_avaliacao_id=str(antiga["id"]))):
        _recusado(db, client_as("admin").post(_url(), json=corpo), 422, SEM_LEGADO)
    corrige = _confirmacao(retifica_avaliacao_id=str(vigente["id"]))
    assert client_as("admin").post(_url(), json=corrige).status_code == 201


def test_corrigir_para_confirmacao_exige_a_indicacao_administrativa(client_as, db):
    errada = _decisao(1)
    _historico(db, errada, apto_lider=False)
    corpo = _confirmacao(retifica_avaliacao_id=str(errada["id"]))
    _recusado(db, client_as("admin").post(_url(), json=corpo), 422, SEM_LEGADO)


def test_nao_apto_com_origem_legado_nao_existe(client_as, db):
    _historico(db, apto_lider=True)
    resposta = client_as("admin").post(_url(), json=_pedido("nao_apto", "legado"))
    _recusado(db, resposta, 422, SEM_LEGADO)


@pytest.mark.parametrize("caso", ["inexistente", "outra_pessoa", "outra_igreja", "ela_mesma"])
def test_corrigir_decisao_que_nao_e_desta_pessoa_e_sempre_o_mesmo_404(client_as, db, caso):
    outra_pessoa = uuid4()
    db.decisoes[(IGREJA_A, outra_pessoa)] = [_decisao(9)]
    _historico(db, _decisao(1), apto_lider=True)
    corpo = _pedido()
    corpo["retifica_avaliacao_id"] = {
        "inexistente": str(uuid4()),
        "outra_pessoa": str(db.decisoes[(IGREJA_A, outra_pessoa)][0]["id"]),
        "outra_igreja": str(db.decisoes[(IGREJA_B, PESSOA_B)][0]["id"]),
        "ela_mesma": corpo["id"],
    }[caso]
    _recusado(db, client_as("admin").post(_url(), json=corpo), 404, "Decisão não encontrada")


# --- Repetição do mesmo pedido ------------------------------------------------


def test_repetir_o_mesmo_pedido_devolve_a_mesma_decisao(client_as, db):
    pedido = _pedido()
    primeira = client_as("pastor").post(_url(), json=pedido)
    segunda = client_as("pastor").post(_url(), json={**pedido, "motivo": f" {MOTIVO} "})
    assert primeira.status_code == segunda.status_code == 201
    assert primeira.json() == segunda.json()
    assert len(db.decisoes[(IGREJA_A, PESSOA)]) == 1


def test_repeticao_vale_mesmo_se_algo_mudou_depois(client_as, db):
    pedido = _pedido()
    primeira = client_as("pastor").post(_url(), json=pedido).json()
    db.decisoes[(IGREJA_A, PESSOA)].insert(0, _decisao(5))
    db.pessoas[(IGREJA_A, PESSOA)]["arquivada"] = True
    repetida = client_as("pastor").post(_url(), json=pedido)
    assert (repetida.status_code, repetida.json()) == (201, primeira)
    assert len(db.decisoes[(IGREJA_A, PESSOA)]) == 2


@pytest.mark.parametrize(
    "mudanca",
    [
        {"motivo": "Outro motivo fictício"},
        {"decisao": "apto", "origem": "legado"},
        {"retifica_avaliacao_id": "anterior"},
        {"autor_id": AUTOR},
    ],
)
def test_mesmo_identificador_com_outro_conteudo_e_409(client_as, db, mudanca):
    anterior = _decisao(1)
    pedido = _pedido()
    guardada = _decisao(2, id=UUID(pedido["id"]), motivo=MOTIVO, autor_id=USUARIO)
    if "autor_id" in mudanca:
        guardada.update(mudanca)
    elif "retifica_avaliacao_id" in mudanca:
        pedido["retifica_avaliacao_id"] = str(anterior["id"])
    else:
        pedido.update(mudanca)
    _historico(db, anterior, guardada, apto_lider=True)
    _recusado(db, client_as("admin").post(_url(), json=pedido), 409, CONFIRA)


def test_identificador_usado_em_outra_pessoa_ou_igreja_e_409_sem_dizer_onde(client_as, db):
    de_outra_pessoa, de_fora = _pedido(), _pedido()
    db.decisoes[(IGREJA_A, uuid4())] = [_decisao(9, id=UUID(de_outra_pessoa["id"]))]
    db.ids_de_fora = {UUID(de_fora["id"])}
    for pedido in (de_outra_pessoa, de_fora):
        _recusado(db, client_as("admin").post(_url(), json=pedido), 409, CONFIRA)


# --- Duas pessoas ao mesmo tempo ----------------------------------------------


def test_quem_espera_a_vez_e_avisado_se_outra_decisao_entrou(client_as, db):
    db.durante_a_espera = lambda: _historico(db, _decisao(4))
    pedido = _pedido()
    _recusado(db, client_as("pastor").post(_url(), json=pedido), 409, CHEGOU_OUTRA)
    # Avisado, o mesmo pedido repetido é uma escolha consciente e entra.
    db.durante_a_espera = lambda: None
    assert client_as("pastor").post(_url(), json=pedido).status_code == 201


def test_clique_duplo_que_espera_recebe_a_propria_decisao(client_as, db):
    pedido = _pedido()
    propria = _decisao(4, id=UUID(pedido["id"]), motivo=MOTIVO, autor_id=USUARIO)
    db.durante_a_espera = lambda: _historico(db, propria)
    resposta = client_as("pastor").post(_url(), json=pedido)
    assert (resposta.status_code, resposta.json()["ordem"]) == (201, 4)
    assert len(db.decisoes[(IGREJA_A, PESSOA)]) == 1


def test_indicacao_retirada_durante_a_espera_vale(client_as, db):
    _historico(db, apto_lider=True)
    db.durante_a_espera = lambda: db.pessoas[(IGREJA_A, PESSOA)].update(apto_lider=False)
    _recusado(db, client_as("admin").post(_url(), json=_confirmacao()), 422, SEM_LEGADO)


def test_historico_e_relido_depois_da_trava_da_pessoa(client_as, db):
    """Igreja, usuário e papel primeiro; depois a Pessoa."""
    assert client_as("admin").post(_url(), json=_pedido()).status_code == 201
    assert [sql for sql, _ in db.executados] == [
        str(leitura._SQL_CENTRAL_ATIVA_TRAVADA), str(registro._SQL_VIGENTE),
        str(leitura._SQL_PESSOA_TRAVADA), str(leitura._SQL_DECISOES), str(registro._SQL_GRAVAR),
    ]


def test_travas_do_registro_sao_as_da_leitura_mais_a_trava():
    assert str(leitura._SQL_PESSOA_TRAVADA) == (
        f"set local lock_timeout = '300ms'; {leitura._SQL_PESSOA} for update of p"
    )
    igreja = "(select i.id from igrejas i where i.id = :t for key share)"
    assert str(leitura._SQL_CENTRAL_ATIVA_TRAVADA) == (
        str(leitura._SQL_CENTRAL_ATIVA).replace("u.igreja_id = :t", f"u.igreja_id = {igreja}")
        + " for share of u, r nowait"
    )


class _TravasCruzadas(Exception):
    pgcode = "40P01"


class _EsperouDemais(Exception):
    pgcode = "55P03"


@pytest.mark.parametrize("erro", [_TravasCruzadas, _EsperouDemais])
@pytest.mark.parametrize("consulta", ["_SQL_CENTRAL_ATIVA_TRAVADA", "_SQL_PESSOA_TRAVADA"])
def test_trava_ocupada_pede_para_tentar_de_novo(client_as, db, consulta, erro):
    db.falhas[getattr(leitura, consulta)] = OperationalError("select", {}, erro())
    _recusado(
        db, client_as("admin").post(_url(), json=_pedido()), 409,
        "Outra alteração estava em andamento. Tente de novo.",
    )


# --- A tela nunca oferece o que o servidor recusa -----------------------------


ESTADOS = {
    "livre": {},
    "arquivada": {"pessoa": {"arquivada": True}},
    "csim": {"pessoa": {"csim": True}},
    "sem_vinculo": {"pessoa_do_usuario": None},
    "a_propria": {"pessoa_do_usuario": PESSOA},
    "autor_de_solicitacao": {"solicitacoes": {(PESSOA_DO_USUARIO, PESSOA)}},
}
HISTORICOS = {
    "vazio": [],
    "nao_apto": [("nao_apto", "avaliacao")],
    "confirmada": [("apto", "legado")],
    "corrigida": [("nao_apto", "avaliacao"), ("apto", "legado")],
    "nao_apto_de_novo": [("apto", "legado"), ("nao_apto", "avaliacao")],
}


@pytest.mark.parametrize("apto_lider", [False, True])
@pytest.mark.parametrize("historico", HISTORICOS)
@pytest.mark.parametrize("estado", ESTADOS)
def test_post_aceita_exatamente_o_que_o_get_oferece(client_as, db, estado, historico, apto_lider):
    preparo = dict(ESTADOS[estado])
    db.pessoas[(IGREJA_A, PESSOA)].update(preparo.pop("pessoa", {}))
    for campo, valor in preparo.items():
        setattr(db, campo, valor)
    linhas = [
        _decisao(ordem, decisao=decisao, origem=origem)
        for ordem, (decisao, origem) in enumerate(HISTORICOS[historico], start=1)
    ]
    guardadas = list(_historico(db, *linhas, apto_lider=apto_lider))

    detalhe = client_as("pastor").get(_url()).json()
    vigente = detalhe["decisao_vigente"]
    # Os três corpos possíveis, como o painel os monta a partir da leitura.
    corpos = {"nao_apto": _pedido(), "reconhecer_legado": _confirmacao()}
    if vigente is not None and vigente["tipo"] == "nao_apto_no_momento":
        corpos["retificar_para_confirmacao"] = _confirmacao(retifica_avaliacao_id=vigente["id"])

    aceitas = set()
    for opcao, corpo in corpos.items():
        db.decisoes[(IGREJA_A, PESSOA)] = list(guardadas)
        resposta = client_as("pastor").post(_url(), json=corpo)
        assert resposta.status_code in {201, 403, 422}
        if resposta.status_code == 201:
            aceitas.add(opcao)
    assert aceitas == set(detalhe["escrita"]["opcoes"])
    assert bool(aceitas) == (detalhe["escrita"]["estado"] == "habilitada")


# --- O motivo não vaza --------------------------------------------------------


@pytest.mark.parametrize(
    ("motivo", "texto"),
    [
        ("   ", "Informe o motivo da decisão"),
        ("x" * 301, "O motivo pode ter até 300 caracteres"),
        ("a\x00b", "O texto tem um caractere invisível que não pode ser salvo. "
                   "Cole de novo sem formatação."),
    ],
)
def test_motivo_invalido_e_recusado_antes_do_banco(client_as, motivo, texto):
    resposta = client_as("pastor", banco=_UnusableDb()).post(_url(), json=_pedido(motivo=motivo))
    assert (resposta.status_code, resposta.json()) == (422, {"detail": texto})


def test_motivo_com_emoji_cortado_e_recusado_sem_repetir_o_texto(client_as, caplog):
    corpo = '{"id":"%s","decisao":"nao_apto","origem":"avaliacao","motivo":"%s \\ud83d"}'
    with caplog.at_level(logging.DEBUG):
        resposta = client_as("pastor", banco=_UnusableDb()).post(
            _url(), content=corpo % (uuid4(), MOTIVO), headers={"content-type": "application/json"}
        )
    assert resposta.status_code == 422
    assert resposta.json()["detail"].startswith("O texto tem um caractere invisível")
    assert MOTIVO not in resposta.text and MOTIVO not in caplog.text


@pytest.mark.parametrize(
    "estrago",
    [
        {"id": None}, {"id": "nao-e-uuid"}, {"decisao": "talvez"}, {"origem": "csim"},
        {"motivo": None}, {"motivo": [MOTIVO]}, {"retifica_avaliacao_id": "nao-e-uuid"},
        {"apto_lider": True}, {"autor_id": str(AUTOR)},
    ],
)
def test_pedido_malformado_nao_devolve_o_que_foi_digitado(client_as, estrago, caplog):
    corpo = {**_pedido(), **estrago}
    with caplog.at_level(logging.DEBUG):
        resposta = client_as("admin", banco=_UnusableDb()).post(
            _url(), json={campo: valor for campo, valor in corpo.items() if valor is not None}
        )
    assert (resposta.status_code, resposta.json()) == (
        422, {"detail": "Pedido inválido. Atualize a página e tente de novo."}
    )
    assert MOTIVO not in caplog.text


@pytest.mark.parametrize("corpo", [f'["{MOTIVO}"]', f'"{MOTIVO}"', f'{{"motivo": "{MOTIVO}"'])
def test_corpo_que_nao_e_um_pedido_tambem_nao_e_repetido(client_as, corpo):
    resposta = client_as("admin", banco=_UnusableDb()).post(
        _url(), content=corpo.encode(), headers={"content-type": "application/json"}
    )
    assert resposta.status_code == 422
    assert MOTIVO not in resposta.text


@pytest.mark.parametrize(
    "falha",
    [
        ProgrammingError("insert", {"motivo": MOTIVO}, Exception(f"recusado: {MOTIVO}")),
        OperationalError("insert", {"motivo": MOTIVO}, Exception("conexão perdida")),
        ValueError(MOTIVO),
    ],
)
@pytest.mark.parametrize("onde", ["_SQL_VIGENTE", "_SQL_GRAVAR"])
def test_falha_do_banco_vira_503_e_nao_mostra_o_motivo(client_as, db, falha, onde, caplog, capfd):
    db.falhas[getattr(registro, onde)] = falha
    with caplog.at_level(logging.DEBUG):
        resposta = client_as("pastor").post(_url(), json=_pedido())
    _recusado(
        db, resposta, 503,
        "Não foi possível registrar a decisão agora. Tente de novo em instantes.",
    )
    saida = capfd.readouterr()
    assert MOTIVO not in caplog.text + saida.out + saida.err


def test_motivo_nunca_vai_para_log_no_caminho_feliz(client_as, db, caplog, capfd):
    with caplog.at_level(logging.DEBUG):
        assert client_as("admin").post(_url(), json=_pedido()).status_code == 201
    saida = capfd.readouterr()
    assert MOTIVO not in caplog.text + saida.out + saida.err


def test_nem_identificador_repetido_nem_espera_viram_erro_do_banco():
    """Um erro no ``insert`` faria o próprio PostgreSQL anotar o comando inteiro."""
    comando = " ".join(str(registro._SQL_GRAVAR).split())
    assert comando.startswith("set local lock_timeout = 0; insert into enviar_avaliacoes ")
    assert "on conflict (id) do nothing" in comando
