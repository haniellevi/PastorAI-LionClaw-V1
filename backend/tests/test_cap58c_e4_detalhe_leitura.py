"""CAP58c E4/E5: GET do detalhe v1, só leitura, com dublês.

Sem banco, rede ou IdP: ``get_current_user`` é uma identidade fictícia e o
banco é um dublê que responde por tenant. Isto NÃO prova RLS nem SQL real;
prova a rota, a ordem das checagens, o filtro explícito por igreja, a pureza
do GET, a indisponibilidade honesta, o que ``escrita`` oferece e a forma aceita
pelo leitor do painel. O POST tem testes próprios em ``test_cap58c_e5_registro``.
"""
from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.exc import OperationalError, ProgrammingError

from app.db.session import get_db
from app.deps import CurrentUser, get_current_user
from app.services import enviar_detalhe as service

IGREJA_A = UUID("aaaaaaaa-0000-0000-0000-000000000001")
IGREJA_B = UUID("bbbbbbbb-0000-0000-0000-000000000002")
USUARIO = UUID("cccccccc-0000-0000-0000-000000000003")
PESSOA = UUID("dddddddd-0000-0000-0000-000000000004")
PESSOA_B = UUID("eeeeeeee-0000-0000-0000-000000000005")
AUTOR = UUID("ffffffff-0000-0000-0000-000000000006")
PESSOA_DO_USUARIO = UUID("dddddddd-0000-0000-0000-000000000007")
MOTIVO_SENSIVEL = "Motivo fictício que nunca pode ir para log"
BASE = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)


def _principal(*roles: str, igreja: UUID = IGREJA_A) -> CurrentUser:
    return CurrentUser(
        app_user_id=str(USUARIO),
        clerk_user_id="clerk-ficticio",
        igreja_id=str(igreja),
        email="ficticio@example.invalid",
        nome="Fictício",
        roles=frozenset(roles),
    )


def _decisao(ordem: int, **extra) -> dict:
    row = {
        "id": uuid4(),
        "ordem": ordem,
        "decisao": "nao_apto",
        "origem": "avaliacao",
        "motivo": MOTIVO_SENSIVEL,
        "autor_id": AUTOR,
        "autor_nome": "Autora Fictícia",
        "criada_em": BASE + timedelta(minutes=ordem),
        "versao_regras": "enviar-sem-criterios-v0",
        "retifica_avaliacao_id": None,
    }
    row.update(extra)
    return row


class _Result:
    def __init__(self, rows):
        self._rows = rows

    def first(self):
        return self._rows[0] if self._rows else None

    def mappings(self):
        return self

    def all(self):
        return list(self._rows)

    def scalar(self):
        return self._rows[0][0] if self._rows else None


class FakeDb:
    """Dublê por tenant: só devolve linhas da igreja passada em ``:t``."""

    def __init__(self):
        self.central_ativa = {IGREJA_A: True, IGREJA_B: True}
        self.pessoa_do_usuario: UUID | None = PESSOA_DO_USUARIO
        # Pares (autor, pessoa) com solicitação de célula ainda aberta.
        self.solicitacoes: set[tuple[UUID, UUID]] = set()
        self.pessoas = {
            (IGREJA_A, PESSOA): {
                "id": PESSOA, "nome": "Pessoa Fictícia", "arquivada": False,
                "csim": False, "apto_lider": False,
            },
            (IGREJA_B, PESSOA_B): {
                "id": PESSOA_B, "nome": "Pessoa da Outra Igreja", "arquivada": False,
                "csim": False, "apto_lider": True,
            },
        }
        self.decisoes = {(IGREJA_A, PESSOA): [], (IGREJA_B, PESSOA_B): [_decisao(1)]}
        self.falha_decisoes: Exception | None = None
        self.executados: list[tuple[str, dict]] = []

    def central(self, params):
        assert params["u"] == USUARIO
        if not self.central_ativa.get(params["t"]):
            return _Result([])
        return _Result([{"pessoa_id": self.pessoa_do_usuario, "autor_nome": "Autora Fictícia"}])

    def pessoa(self, params):
        row = self.pessoas.get((params["t"], params["p"]))
        if row is None:
            return _Result([])
        return _Result([{**row, "autor_de_solicitacao":
                         (params["ator"], params["p"]) in self.solicitacoes}])

    def execute(self, stmt, params=None):
        sql = str(stmt)
        params = dict(params or {})
        self.executados.append((sql, params))
        tenant = params["t"]
        if stmt is service._SQL_CENTRAL_ATIVA:
            return self.central(params)
        if stmt is service._SQL_PESSOA:
            return self.pessoa(params)
        if stmt is service._SQL_DECISOES:
            if self.falha_decisoes is not None:
                raise self.falha_decisoes
            return _Result(self.decisoes.get((tenant, params["p"]), []))
        raise AssertionError(f"consulta inesperada: {sql}")

    def __getattr__(self, name):
        # commit, flush, add, delete, begin_nested...: o GET não escreve.
        raise AssertionError(f"o GET não pode usar db.{name}")


class _UnusableDb:
    def __getattr__(self, name):
        raise AssertionError(f"o banco não deve ser acessado neste caminho ({name})")


@pytest.fixture()
def db():
    return FakeDb()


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


def _url(pessoa: UUID = PESSOA) -> str:
    return f"/enviar/pessoas/{pessoa}/avaliacoes"


# --- Leitor do painel (frontend/src/lib/enviar-detalhe.ts, 5cf7a892), portado -----

_TIPOS = {"nao_apto_no_momento", "confirma_indicacao_administrativa"}
_OPCOES = {"nao_apto", "reconhecer_legado", "retificar_para_confirmacao"}
_MOTIVOS = {
    "capacidade_desligada", "pessoa_arquivada", "pessoa_csim", "autoavaliacao",
    "sem_vinculo_pessoa", "autor_de_solicitacao_pendente",
}
_MAX_SAFE = 2**53 - 1


def _decisao_e2(d) -> bool:
    if not isinstance(d, dict):
        return False
    if not (isinstance(d.get("id"), str) and type(d.get("ordem")) is int
            and abs(d["ordem"]) <= _MAX_SAFE and isinstance(d.get("motivo"), str)
            and isinstance(d.get("criada_em"), str) and isinstance(d.get("versao_regras"), str)):
        return False
    if d.get("tipo") not in _TIPOS:
        return False
    par = (d.get("decisao"), d.get("origem"))
    esperado = (
        ("nao_apto", "avaliacao") if d["tipo"] == "nao_apto_no_momento" else ("apto", "legado")
    )
    if par != esperado:
        return False
    autor = d.get("autor")
    if not (isinstance(autor, dict) and isinstance(autor.get("id"), str)
            and (autor.get("nome") is None or isinstance(autor.get("nome"), str))):
        return False
    return d.get("retifica_avaliacao_id") is None or isinstance(d["retifica_avaliacao_id"], str)


def e2_reconhece(raw) -> bool:
    """True quando ``lerDetalheAvaliacao`` do E2 devolveria ``formato: 'v1'``."""
    if not isinstance(raw, dict) or raw.get("contrato") != "enviar-detalhe-v1":
        return False
    p, r = raw.get("pessoa"), raw.get("regras")
    ind, e = raw.get("indicacao_administrativa"), raw.get("escrita")
    if not (isinstance(p, dict) and isinstance(p.get("id"), str)
            and isinstance(p.get("nome"), str)
            and type(p.get("arquivada")) is bool and type(p.get("csim")) is bool):
        return False
    if not (isinstance(r, dict) and isinstance(r.get("versao"), str)
            and isinstance(r.get("status"), str)):
        return False
    if raw.get("criterios") != [
        {"criterio": c, "estado": "nao_informada"} for c in ("uv", "cd", "reencontro")
    ]:
        return False
    if not (isinstance(ind, dict) and type(ind.get("apto_lider")) is bool
            and ind.get("prova_formacao") is False):
        return False
    if raw.get("efeito_operacional") != "nenhum":
        return False
    decisoes = raw.get("decisoes")
    if not isinstance(decisoes, list) or not all(_decisao_e2(d) for d in decisoes):
        return False
    ordenadas = sorted(decisoes, key=lambda d: d["ordem"], reverse=True)
    if len({d["ordem"] for d in ordenadas}) != len(ordenadas):
        return False
    vigente = raw.get("decisao_vigente")
    if ordenadas:
        topo = ordenadas[0]
        if not (isinstance(vigente, dict) and vigente.get("id") == topo["id"]
                and vigente.get("tipo") == topo["tipo"]):
            return False
    elif vigente is not None:
        return False
    if not isinstance(e, dict) or e.get("estado") not in {"fechada", "habilitada"}:
        return False
    if not (e.get("motivo") is None or e.get("motivo") in _MOTIVOS):
        return False
    opcoes = e.get("opcoes")
    if not isinstance(opcoes, list) or not all(o in _OPCOES for o in opcoes):
        return False
    if len(set(opcoes)) != len(opcoes):
        return False
    if e["estado"] == "fechada" and opcoes:
        return False
    if e["estado"] == "habilitada" and (not opcoes or e.get("motivo") is not None):
        return False
    confirmacoes = [o for o in opcoes if o != "nao_apto"]
    if len(confirmacoes) > 1 or (confirmacoes and not ind["apto_lider"]):
        return False
    return "retificar_para_confirmacao" not in opcoes or bool(
        ordenadas and ordenadas[0]["tipo"] == "nao_apto_no_momento"
    )


# --- Rotas --------------------------------------------------------------------


def test_app_registra_detalhe_registro_e_colecoes_de_leitura():
    from app.main import create_app

    rotas = {
        (metodo, rota.path)
        for rota in create_app().routes
        for metodo in getattr(rota, "methods", ()) or ()
    }
    enviar = {(m, p) for m, p in rotas if p.startswith("/enviar")}
    assert enviar == {
        ("GET", "/enviar/pessoas"),
        ("GET", "/enviar/historico"),
        ("GET", "/enviar/pessoas/{pessoa_id}/avaliacoes"),
        ("POST", "/enviar/pessoas/{pessoa_id}/avaliacoes"),
        ("GET", "/enviar/pedidos-lideranca/capacidade"),
        ("GET", "/enviar/pedidos-lideranca"),
        ("GET", "/enviar/pedidos-lideranca/meus"),
        ("POST", "/enviar/pedidos-lideranca"),
        ("POST", "/enviar/pedidos-lideranca/{pedido_id}/aprovar"),
        ("POST", "/enviar/pedidos-lideranca/{pedido_id}/recusar"),
    }


@pytest.mark.parametrize("caminho", ["/enviar/pessoas", "/enviar/historico"])
def test_colecoes_recusam_acesso_fora_da_central(client_as, caminho):
    resposta = client_as("lider_celula", banco=_UnusableDb()).get(caminho)
    assert resposta.status_code == 403


# --- Acesso -------------------------------------------------------------------


@pytest.mark.parametrize(
    "papel", ["lider_celula", "lider_g12", "lider_consol", "lider_mult", "membro", "operador"]
)
def test_fora_da_central_recebe_403_antes_do_banco(client_as, papel):
    resposta = client_as(papel, banco=_UnusableDb()).get(_url())
    assert resposta.status_code == 403
    assert MOTIVO_SENSIVEL not in resposta.text


@pytest.mark.parametrize("papel", ["admin", "pastor"])
def test_central_ativa_le_o_detalhe(client_as, papel):
    resposta = client_as(papel).get(_url())
    assert resposta.status_code == 200
    assert resposta.json()["contrato"] == "enviar-detalhe-v1"


def test_central_revalidada_no_banco_e_inativa_recebe_403_sem_ler_pessoa(client_as, db):
    db.central_ativa[IGREJA_A] = False
    resposta = client_as("pastor").get(_url())
    assert resposta.status_code == 403
    assert resposta.json() == {"detail": "Acesso à coordenação indisponível"}
    assert [sql for sql, _ in db.executados] == [str(service._SQL_CENTRAL_ATIVA)]


def test_revalidacao_exige_usuario_ativo_e_papel_central_no_mesmo_tenant():
    sql = " ".join(str(service._SQL_CENTRAL_ATIVA).split())
    assert "u.status = 'ativo'" in sql
    assert "r.papel in ('admin', 'pastor')" in sql
    assert "u.igreja_id = :t" in sql and "r.igreja_id = u.igreja_id" in sql


def test_pessoa_id_malformado_nao_consulta_dados(client_as):
    resposta = client_as("admin", banco=_UnusableDb()).get("/enviar/pessoas/nao-e-uuid/avaliacoes")
    assert resposta.status_code == 422


# --- Isolamento por igreja ----------------------------------------------------


def test_pessoa_de_outra_igreja_e_o_mesmo_404_de_inexistente(client_as, db):
    outra = client_as("admin").get(_url(PESSOA_B))
    inexistente = client_as("admin").get(_url(uuid4()))
    assert outra.status_code == inexistente.status_code == 404
    assert outra.json() == inexistente.json() == {"detail": "Pessoa não encontrada"}
    assert "Outra Igreja" not in outra.text


def test_toda_consulta_usa_o_tenant_autenticado(client_as, db):
    db.decisoes[(IGREJA_B, PESSOA_B)] = [_decisao(1)]
    assert client_as("admin", igreja=IGREJA_B).get(_url(PESSOA_B)).status_code == 200
    assert client_as("admin", igreja=IGREJA_A).get(_url(PESSOA)).status_code == 200
    tenants = [params["t"] for _, params in db.executados]
    assert tenants == [IGREJA_B] * 3 + [IGREJA_A] * 3


def test_solicitacao_pendente_so_conta_a_aberta_da_mesma_igreja_sobre_a_pessoa():
    sql = " ".join(str(service._SQL_PESSOA).split())
    assert "s.igreja_id = p.igreja_id" in sql and "s.solicitante_id = :ator" in sql
    assert "s.status in ('aguardando', 'ajuste_solicitado')" in sql
    assert "s.pessoa_id = p.id" in sql and "s.payload_proposto->>'novo_lider_id'" in sql


@pytest.mark.parametrize("consulta", ["_SQL_PESSOA", "_SQL_DECISOES"])
def test_filtro_explicito_por_igreja_alem_da_rls(consulta):
    sql = " ".join(str(getattr(service, consulta)).split())
    alias = "p" if consulta == "_SQL_PESSOA" else "a"
    assert f"where {alias}.igreja_id = :t" in sql


def test_nome_do_autor_so_e_resolvido_na_mesma_igreja():
    sql = " ".join(str(service._SQL_DECISOES).split())
    assert "u.igreja_id = a.igreja_id and u.id = a.autor_id" in sql
    assert "ap.igreja_id = u.igreja_id and ap.id = u.pessoa_id" in sql


# --- Visibilidade e conteúdo --------------------------------------------------


def test_historico_vazio_e_verdadeiro_e_nunca_vira_nao_apto(client_as):
    corpo = client_as("pastor").get(_url()).json()
    assert corpo["decisoes"] == [] and corpo["decisao_vigente"] is None
    assert corpo["indicacao_administrativa"] == {
        "apto_lider": False, "prova_formacao": False, "quem_altera": "admin",
    }
    assert corpo["efeito_operacional"] == "nenhum"
    assert e2_reconhece(corpo)


def test_decisoes_por_ordem_do_servidor_com_motivo_para_a_central(client_as, db):
    antiga = _decisao(3, criada_em=BASE + timedelta(days=9))
    nova = _decisao(7, autor_nome=None, decisao="apto", origem="legado")
    db.pessoas[(IGREJA_A, PESSOA)]["apto_lider"] = True
    db.decisoes[(IGREJA_A, PESSOA)] = [antiga, nova]
    corpo = client_as("admin").get(_url()).json()
    assert [d["ordem"] for d in corpo["decisoes"]] == [7, 3]
    assert corpo["decisao_vigente"]["id"] == str(nova["id"])
    assert corpo["decisoes"][0]["tipo"] == "confirma_indicacao_administrativa"
    assert corpo["decisoes"][0]["autor"] == {"id": str(AUTOR), "nome": None}
    assert corpo["decisoes"][1]["motivo"] == MOTIVO_SENSIVEL
    assert "Apto" not in str(corpo)
    assert e2_reconhece(corpo)


@pytest.mark.parametrize(
    ("arquivada", "csim", "motivo"),
    [(True, False, "pessoa_arquivada"), (False, True, "pessoa_csim"),
     (True, True, "pessoa_arquivada")],
)
def test_pessoa_fora_nao_recebe_decisao_mas_o_historico_fica(
    client_as, db, arquivada, csim, motivo
):
    db.pessoas[(IGREJA_A, PESSOA)].update(arquivada=arquivada, csim=csim, apto_lider=True)
    db.decisoes[(IGREJA_A, PESSOA)] = [_decisao(1)]
    corpo = client_as("pastor").get(_url()).json()
    assert corpo["escrita"] == {"estado": "fechada", "motivo": motivo, "opcoes": []}
    assert corpo["pessoa"]["arquivada"] is arquivada and corpo["pessoa"]["csim"] is csim
    assert corpo["decisoes"]  # histórico continua visível para a Central
    assert e2_reconhece(corpo)


@pytest.mark.parametrize(
    ("preparo", "motivo"),
    [
        ({"pessoa_do_usuario": None}, "sem_vinculo_pessoa"),
        ({"pessoa_do_usuario": PESSOA}, "autoavaliacao"),
        ({"solicitacoes": {(PESSOA_DO_USUARIO, PESSOA)}}, "autor_de_solicitacao_pendente"),
    ],
)
def test_sem_autoridade_a_leitura_fica_e_o_registro_fecha(client_as, db, preparo, motivo):
    for campo, valor in preparo.items():
        setattr(db, campo, valor)
    db.decisoes[(IGREJA_A, PESSOA)] = [_decisao(1)]
    corpo = client_as("pastor").get(_url()).json()
    assert corpo["escrita"] == {"estado": "fechada", "motivo": motivo, "opcoes": []}
    assert len(corpo["decisoes"]) == 1
    assert e2_reconhece(corpo)


def test_solicitacao_sobre_outra_pessoa_ou_de_outro_autor_nao_fecha(client_as, db):
    db.solicitacoes = {(PESSOA_DO_USUARIO, PESSOA_B), (AUTOR, PESSOA)}
    assert client_as("pastor").get(_url()).json()["escrita"]["estado"] == "habilitada"


@pytest.mark.parametrize(
    ("apto_lider", "decisoes", "opcoes"),
    [
        (False, [], ["nao_apto"]),
        (False, [("nao_apto", "avaliacao")], ["nao_apto"]),
        (True, [], ["nao_apto", "reconhecer_legado"]),
        (True, [("apto", "legado")], ["nao_apto", "reconhecer_legado"]),
        (True, [("nao_apto", "avaliacao")], ["nao_apto", "retificar_para_confirmacao"]),
        (True, [("nao_apto", "avaliacao"), ("apto", "legado")],
         ["nao_apto", "reconhecer_legado"]),
    ],
)
def test_opcoes_oferecidas_sao_as_da_regra_do_registro(
    client_as, db, apto_lider, decisoes, opcoes
):
    db.pessoas[(IGREJA_A, PESSOA)]["apto_lider"] = apto_lider
    db.decisoes[(IGREJA_A, PESSOA)] = [
        _decisao(ordem, decisao=decisao, origem=origem)
        for ordem, (decisao, origem) in enumerate(decisoes, start=1)
    ]
    corpo = client_as("admin").get(_url()).json()
    assert corpo["escrita"] == {"estado": "habilitada", "motivo": None, "opcoes": opcoes}
    assert e2_reconhece(corpo)


def test_retificacao_vinculada_aparece_e_e_aceita_pelo_e2(client_as, db):
    primeira = _decisao(1)
    correcao = _decisao(2, decisao="apto", origem="legado", retifica_avaliacao_id=primeira["id"])
    db.pessoas[(IGREJA_A, PESSOA)]["apto_lider"] = True
    db.decisoes[(IGREJA_A, PESSOA)] = [correcao, primeira]
    corpo = client_as("pastor").get(_url()).json()
    assert corpo["decisoes"][0]["retifica_avaliacao_id"] == str(primeira["id"])
    assert e2_reconhece(corpo)


# --- Pureza do GET ------------------------------------------------------------


def test_get_nao_trava_nao_grava_e_nao_faz_commit(client_as, db):
    db.decisoes[(IGREJA_A, PESSOA)] = [_decisao(1)]
    assert client_as("admin").get(_url()).status_code == 200
    for sql, _ in db.executados:
        normalizado = " ".join(sql.lower().split())
        assert normalizado.startswith("select ")
        for proibido in (
            "for update", "for share", "insert ", "update ", "delete ", "nextval", "setval",
        ):
            assert proibido not in normalizado
    # FakeDb.__getattr__ falharia em commit/flush/add; chegar aqui prova que não foram usados.


# --- Indisponibilidade --------------------------------------------------------


@pytest.mark.parametrize(
    "falha",
    [
        ProgrammingError("select", {}, Exception('relation "enviar_avaliacoes" does not exist')),
        OperationalError("select", {}, Exception("conexão perdida")),
    ],
)
def test_consulta_de_decisoes_que_falha_vira_503_e_nunca_lista_vazia(client_as, db, falha, caplog):
    db.falha_decisoes = falha
    with caplog.at_level(logging.DEBUG):
        resposta = client_as("pastor").get(_url())
    assert resposta.status_code == 503
    assert resposta.json() == {"detail": "Decisões pastorais indisponíveis no momento"}
    assert "decisoes" not in resposta.text
    assert "enviar_avaliacoes" not in resposta.text
    assert "enviar_avaliacoes" not in caplog.text


@pytest.mark.parametrize(
    "estrago",
    [
        {"versao_regras": "outra"},
        {"decisao": "apto", "origem": "avaliacao"},
        {"motivo": " com espaço "},
        {"criada_em": datetime(2026, 12, 1, 12, 0)},
        {"ordem": 2**53},
        {"coluna_inesperada": 1},
    ],
)
def test_registro_incompativel_vira_503_sem_vazar_motivo(client_as, db, estrago, caplog):
    db.decisoes[(IGREJA_A, PESSOA)] = [{**_decisao(1), **estrago}]
    with caplog.at_level(logging.DEBUG):
        resposta = client_as("admin").get(_url())
    assert resposta.status_code == 503
    assert MOTIVO_SENSIVEL not in resposta.text
    assert MOTIVO_SENSIVEL not in caplog.text


def test_historico_duplicado_vira_503(client_as, db):
    repetida = _decisao(1)
    db.decisoes[(IGREJA_A, PESSOA)] = [repetida, dict(repetida)]
    assert client_as("admin").get(_url()).status_code == 503


def test_motivo_nunca_vai_para_log_no_caminho_feliz(client_as, db, caplog):
    db.decisoes[(IGREJA_A, PESSOA)] = [_decisao(1)]
    with caplog.at_level(logging.DEBUG):
        resposta = client_as("admin").get(_url())
    assert resposta.status_code == 200
    assert MOTIVO_SENSIVEL not in caplog.text
