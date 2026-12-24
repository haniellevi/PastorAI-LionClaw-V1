"""Arquivar uma pessoa depois de uma decisão lançada, em PostgreSQL 17 e pelo app inteiro.

Opt-in via ``RLS_TEST_DATABASE_URL`` (guard D5.1 de ``conftest_rls``). Cadastro, app e
encontros determinísticos são os de ``test_salvar_ao_mesmo_tempo_pg17``. Dados fictícios.

Em produção, toda consolidação nasce com uma pendência de fonovisita na fila. O gatilho
que a abre está aplicado lá, mas não tem arquivo neste ramo: aqui ele é criado só no
banco descartável. As outras pendências vêm da decisão e do motor de SLA de verdade.
"""
from __future__ import annotations

import datetime as dt
import uuid

import pytest
from sqlalchemy.orm import Session

from app.db.tenant_session import mark_tenant_scoped
from app.services.sla_engine import SlaEngine
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_cap20_u1_pg17 import _delete, engine, template  # noqa: F401 - fixtures reutilizadas
from tests.test_salvar_ao_mesmo_tempo_pg17 import (  # noqa: F401 - fixtures reutilizadas
    _administrador,
    _celula,
    _conta,
    _encontros,
    _executar,
    _igreja,
    _pessoa,
    _status,
    http,
)

pytestmark = pytest.mark.rls_integration

GATILHO_DE_PRODUCAO = """
alter table work_queue_items add column if not exists consolidacao_id uuid;
create or replace function fn_consolidacao_creates_fonovisita() returns trigger language plpgsql as $$
begin
  insert into work_queue_items(igreja_id, consolidacao_id, tipo, titulo, pessoa_id, responsavel_id,
                               status, prioridade)
  values (new.igreja_id, new.id, 'fonovisita', 'Fonovisita de consolidação pendente', new.pessoa_id,
          new.responsavel_id, 'aberto', 1);
  return new;
end $$;
create or replace trigger trg_consolidacao_creates_fonovisita after insert on consolidacoes
  for each row execute function fn_consolidacao_creates_fonovisita();
"""


class _Casa:
    """Uma igreja com quem arquiva e quem consolida. O que ela faz passa pelas rotas."""

    def __init__(self, engine, http, vizinha=None):  # noqa: F811
        self.engine, self.http, self.vizinha = engine, http, vizinha
        self.id = _igreja(engine)
        self.admin = _administrador(engine, self.id)
        self.consolidador = _conta(engine, self.id, "lider_consol")

    def pedir(self, quem, metodo, caminho, corpo=None):
        return self.http.request(metodo, caminho, json=corpo, headers=quem["headers"])

    def pessoa(self) -> uuid.UUID:
        """A igreja vizinha tem uma pendência que aponta para a mesma pessoa."""
        pessoa = _pessoa(self.engine, self.id)
        if self.vizinha:
            self.vizinha.item(pessoa, "fonovisita")
        return pessoa

    def item(self, pessoa, tipo, titulo="Item fictício", contexto=None, status="aberto") -> uuid.UUID:
        item = uuid.uuid4()
        _executar(self.engine, "insert into work_queue_items(id, igreja_id, tipo, titulo, contexto, pessoa_id, status) "
                  "values (:q, :i, :t, :n, :c, :p, :s)", q=item, i=self.id, t=tipo, n=titulo, c=contexto, p=pessoa, s=status)
        return item

    def lancar(self, pessoa, vinculo):
        return self.pedir(self.admin, "POST", "/consolidacao/decisao", {"pessoa": str(pessoa), "vinculo": vinculo})

    def decidir(self, pessoa, vinculo) -> str:
        consolidacao = self.lancar(pessoa, vinculo).json()["consolidacaoId"]
        assert _status(self.pedir(self.admin, "POST", "/pipeline/assign-consolidador", {
            "consolidacaoId": consolidacao, "responsavelId": str(self.consolidador["id"])})) == [(200, "")]
        return consolidacao

    def confirmar(self, consolidacao, etapa="fonovisita", *, concluir=False, quem=None):
        return self.pedir(quem or self.consolidador, "POST", "/pipeline/advance-stage",
                          {"consolidacaoId": consolidacao, "etapa": etapa, "concluir": concluir})

    def fonovisita(self, pessoa):
        """O botão Fonovisita do painel."""
        return self.pedir(self.admin, "POST", "/pipeline/fonovisita", {"pessoaId": str(pessoa)})

    def confirmada_antes_do_conserto(self, consolidacao, *, concluida) -> None:
        """O que já existe em produção: a etapa anda e a pendência fica aberta."""
        _executar(self.engine, "insert into consolidacao_etapas(igreja_id, consolidacao_id, etapa, concluida) "
                  "select :i, :c, e, true from unnest(array['fonovisita', 'conectou_celula']) e "
                  "where :f or e = 'fonovisita'", i=self.id, c=consolidacao, f=concluida)
        _executar(self.engine, "update consolidacoes set concluida = :f where id = :c", c=consolidacao, f=concluida)

    def prazo_vencido(self) -> None:
        """O motor de SLA do cron, com o relógio 72 horas à frente. O WhatsApp fica fechado."""
        with Session(self.engine, autoflush=False, expire_on_commit=False) as db:
            mark_tenant_scoped(db, self.id, source="cron_sla")
            SlaEngine().run_for_igreja(db, self.id, dt.datetime.now(dt.UTC) + dt.timedelta(hours=72))

    def previa(self, pessoa) -> dict:
        return self.pedir(self.admin, "GET", f"/contacts/{pessoa}/offboarding-preflight").json()

    def arquivar(self, pessoa):
        return self.pedir(self.admin, "POST", f"/contacts/{pessoa}/archive", {"motivo": "Motivo fictício"})

    def reativar(self, pessoa):
        return self.pedir(self.admin, "POST", f"/contacts/{pessoa}/unarchive")

    def fila(self, pessoa) -> list[tuple]:
        return [tuple(linha) for linha in _executar(
            self.engine, "select tipo::text, titulo, status::text from work_queue_items "
            "where igreja_id = :i and pessoa_id = :p order by 1, 2, 3", i=self.id, p=pessoa)]

    def situacao(self, pessoa) -> tuple:
        """Pessoa arquivada? E a consolidação: concluída? abandonada?"""
        return tuple(_executar(
            self.engine, "select p.arquivada_em is not null, c.concluida, c.abandonada_em is not null "
            "from pessoas p join consolidacoes c on c.pessoa_id = p.id where p.id = :p", p=pessoa)[0])


@pytest.fixture()
def casa(engine, http):  # noqa: F811
    """Ao fim de cada teste, nada pode ter mudado na igreja vizinha."""
    with engine.begin() as conn:
        conn.exec_driver_sql(GATILHO_DE_PRODUCAO)
    vizinha = _Casa(engine, http)
    vizinha.decidir(vizinha.pessoa(), "visitante")
    yield _Casa(engine, http, vizinha)
    assert _executar(engine, "select distinct status::text from work_queue_items where igreja_id = :i",
                     i=vizinha.id) == [("aberto",)]
    assert _executar(engine, "select distinct concluida, abandonada_em is null from consolidacoes "
                     "where igreja_id = :i", i=vizinha.id) == [(False, True)]


# --------------------------------------------------------------------------
# Confirmar a etapa
# --------------------------------------------------------------------------
def test_confirmar_a_fonovisita_fecha_a_pendencia_dela_e_a_avulsa(casa):
    pessoa, outra = casa.pessoa(), casa.pessoa()
    casa.fonovisita(pessoa)  # antes da decisão
    consolidacao = casa.decidir(pessoa, "visitante")
    casa.decidir(outra, "celula")
    abertas = casa.fila(pessoa)
    assert [(tipo, status) for tipo, _, status in abertas] == [
        ("conectar_celula", "aberto"), ("fonovisita", "aberto"), ("fonovisita", "aberto")]

    for pedido, codigo in (
        ({"quem": casa.admin}, 403),       # não é o responsável
        ({"concluir": True}, 409),         # falta conectar à célula: nada do pedido fica gravado
        ({"etapa": "visita_1"}, 200),      # outra etapa
    ):
        assert casa.confirmar(consolidacao, **pedido).status_code == codigo
        assert casa.fila(pessoa) == abertas

    assert _status(casa.confirmar(consolidacao)) == [(200, "")]
    assert [(tipo, status) for tipo, _, status in casa.fila(pessoa)] == [
        ("conectar_celula", "aberto"), ("fonovisita", "resolvido"), ("fonovisita", "resolvido")]
    assert [status for *_, status in casa.fila(outra)] == ["aberto"]


@pytest.mark.parametrize("concluir", [False, True], ids=["so_a_etapa", "concluida"])
def test_fonovisita_ja_confirmada_nao_abre_outra_pendencia(casa, concluir):
    """O botão ficou na tela de quem não atualizou, e a pendência nova ninguém fecharia."""
    pessoa = casa.pessoa()
    consolidacao = casa.decidir(pessoa, "celula")
    casa.confirmada_antes_do_conserto(consolidacao, concluida=False)
    assert casa.fonovisita(pessoa).json()["status"] == "updated", "a pendência ainda está aberta"
    casa.confirmar(consolidacao, "conectou_celula")
    assert _status(casa.confirmar(consolidacao, concluir=concluir)) == [(200, "")]

    fila, recusa = casa.fila(pessoa), casa.fonovisita(pessoa)
    assert (recusa.status_code, recusa.json()) == (
        409, {"detail": "Esta fonovisita já foi confirmada. Atualize a tela."})
    assert casa.fila(pessoa) == fila


def test_fonovisita_de_quem_voltou_abre_pendencia_nova(casa):
    """A etapa confirmada é da consolidação que o arquivamento abandonou; na nova, falta confirmar."""
    pessoa = casa.pessoa()
    casa.confirmar(casa.decidir(pessoa, "celula"))
    assert _status(casa.arquivar(pessoa), casa.reativar(pessoa)) == [(200, "")] * 2
    casa.decidir(pessoa, "celula")
    _executar(casa.engine, "update work_queue_items set status = 'resolvido' where igreja_id = :i", i=casa.id)
    assert casa.fonovisita(pessoa).json()["status"] == "created"


# --------------------------------------------------------------------------
# Arquivar
# --------------------------------------------------------------------------
@pytest.mark.parametrize(("vinculo", "antes", "atrasou", "abertas"), [
    ("celula", None, False, 1),
    ("visitante", None, False, 2),
    ("visitante", None, True, 5),  # as duas atrasam, e a própria consolidação também
    ("celula", "etapa confirmada", True, 2),
    ("celula", "concluída", True, 2),
])
def test_arquivar_encerra_junto_o_que_nasceu_da_decisao(casa, vinculo, antes, atrasou, abertas):
    pessoa = casa.pessoa()
    consolidacao = casa.decidir(pessoa, vinculo)
    if antes:
        casa.confirmada_antes_do_conserto(consolidacao, concluida=antes == "concluída")
    if atrasou:
        casa.prazo_vencido()
    fila = casa.fila(pessoa)
    assert [status for *_, status in fila] == ["aberto"] * abertas

    previa = casa.previa(pessoa)
    assert (previa["pode_arquivar"], previa["bloqueadores"]) == (True, [])
    encerra = [i for i in previa["automaticos"] if i["tipo"] != "consolidacao_abandonada"]
    assert sorted((i["tipo"], i["rotulo"], i["recurso_nome"], i["acao_recomendada"]) for i in encerra) == sorted(
        ("fila_trabalho_encerrada", "Pendência da fila será encerrada", titulo, None) for _, titulo, _ in fila)
    assert len(previa["automaticos"]) - len(encerra) == (0 if antes == "concluída" else 1)
    assert casa.fila(pessoa) == fila, "ver a prévia não grava nada"

    assert _status(casa.arquivar(pessoa)) == [(200, "")]
    assert casa.fila(pessoa) == [(tipo, titulo, "resolvido") for tipo, titulo, _ in fila]
    assert casa.situacao(pessoa) == (True, antes == "concluída", antes != "concluída")


def test_quem_confirmou_depois_do_atraso_so_tem_o_escalonamento_para_encerrar(casa):
    """A pendência já fechou com a etapa e não é anunciada de novo. O atraso que ela gerou sai no arquivamento."""
    pessoa = casa.pessoa()
    consolidacao = casa.decidir(pessoa, "celula")
    casa.prazo_vencido()
    assert _status(casa.confirmar(consolidacao)) == [(200, "")]
    atraso, fonovisita = casa.fila(pessoa)
    assert (atraso[0], atraso[2], fonovisita[2]) == ("atendimento", "aberto", "resolvido")

    previa = casa.previa(pessoa)
    assert (previa["pode_arquivar"], previa["bloqueadores"]) == (True, [])
    assert [i["recurso_nome"] for i in previa["automaticos"]] == [None, atraso[1]]
    assert _status(casa.arquivar(pessoa)) == [(200, "")]
    assert {status for *_, status in casa.fila(pessoa)} == {"resolvido"}


@pytest.mark.parametrize("fechar", ["confirmar", "arquivar"])
def test_pendencia_antiga_sem_estado_tambem_fecha(casa, fechar):
    """A listagem da fila mostra como aberta a pendência que está sem estado."""
    pessoa = casa.pessoa()
    consolidacao = casa.decidir(pessoa, "celula")
    _executar(casa.engine, "update work_queue_items set status = null where igreja_id = :i", i=casa.id)
    assert _status(casa.confirmar(consolidacao) if fechar == "confirmar" else casa.arquivar(pessoa)) == [(200, "")]
    assert [status for *_, status in casa.fila(pessoa)] == ["resolvido"]


def _escalonamento(casa, pessoa, origem):
    casa.item(pessoa, "atendimento", "Escalonamento SLA: Item fictício",
              f"SLA relatorio sem resposta do líder (work_queue:{origem})")


BARRAM = {
    "lider_de_celula": ("celula_lider", lambda c, p: _celula(c.engine, c.id, p)),
    "vinculo_ativo": ("celula_membro_ativo", lambda c, p: _executar(
        c.engine, "insert into celula_membro(igreja_id, celula_id, pessoa_id, papel) values (:i, :c, :p, 'membro')",
        i=c.id, c=_celula(c.engine, c.id, c.admin["pessoa"]), p=p)),
    "acesso_ao_painel": ("acesso_painel_ativo", lambda c, p: _conta(c.engine, c.id, "pastor", pessoa=p)),
    "atendimento": ("fila_trabalho_aberta", lambda c, p: c.item(p, "atendimento")),
    "visitante": ("fila_trabalho_aberta", lambda c, p: c.item(p, "visitante")),
    "atraso_de_relatorio": ("fila_trabalho_aberta", lambda c, p: _escalonamento(
        c, p, c.item(p, "relatorio", status="resolvido"))),
    "atraso_de_outra_pessoa": ("fila_trabalho_aberta", lambda c, p: _escalonamento(
        c, p, c.item(c.pessoa(), "fonovisita"))),
}


@pytest.mark.parametrize("caso", BARRAM)
def test_o_resto_continua_barrando_e_nada_e_gravado(casa, caso):
    tipo, acontecer = BARRAM[caso]
    pessoa = casa.pessoa()
    casa.decidir(pessoa, "visitante")
    acontecer(casa, pessoa)
    fila, previa = casa.fila(pessoa), casa.previa(pessoa)
    assert (previa["pode_arquivar"], [b["tipo"] for b in previa["bloqueadores"]]) == (False, [tipo])
    recusa = casa.arquivar(pessoa)
    assert (recusa.status_code, recusa.json()["detail"]) == (409, previa)
    assert (casa.fila(pessoa), casa.situacao(pessoa)) == (fila, (False, False, False))


def test_fonovisita_de_quem_nao_tem_consolidacao_continua_barrando(casa):
    pessoa = casa.pessoa()
    casa.fonovisita(pessoa)
    assert [b["tipo"] for b in casa.previa(pessoa)["bloqueadores"]] == ["fila_trabalho_aberta"]
    assert casa.arquivar(pessoa).status_code == 409
    assert [status for *_, status in casa.fila(pessoa)] == ["aberto"]


# --------------------------------------------------------------------------
# Ao mesmo tempo
# --------------------------------------------------------------------------
@pytest.mark.parametrize("outro", ["confirmar", "confirmar e concluir", "assumir"])
def test_arquivar_ao_mesmo_tempo_que_mexem_na_pendencia(engine, casa, outro):  # noqa: F811
    """Confirmar trava a consolidação e depois a fila; arquivar também, já com a pessoa travada."""

    def preparar(arquivar_primeiro: bool):
        pessoa = casa.pessoa()
        consolidacao = casa.decidir(pessoa, "celula")
        if outro == "assumir":
            item, = _executar(engine, "select id from work_queue_items where igreja_id = :i and pessoa_id = :p",
                              i=casa.id, p=pessoa)[0]
            mexer = lambda: casa.pedir(  # noqa: E731
                casa.consolidador, "POST", f"/work-queue/{item}/action", {"action": "assume"})
        else:
            casa.confirmar(consolidacao, "conectou_celula")
            mexer = lambda: casa.confirmar(consolidacao, concluir="concluir" in outro)  # noqa: E731
        pedidos = [lambda: casa.arquivar(pessoa), mexer]
        return (*(pedidos if arquivar_primeiro else reversed(pedidos)), pessoa)

    for arquivar_primeiro in (True, False):
        for um, dois, pessoa in _encontros(engine, lambda p=arquivar_primeiro: preparar(p)):
            arquivou, mexeu = (um, dois) if arquivar_primeiro else (dois, um)
            assert _status(arquivou) == [(200, "")]
            assert mexeu.status_code in (200, 409), mexeu.text
            concluiu = "concluir" in outro and mexeu.status_code == 200
            assert casa.situacao(pessoa) == (True, concluiu, not concluiu)
            assert {status for *_, status in casa.fila(pessoa)} == {"resolvido"}


@pytest.mark.parametrize("com_decisao", [False, True], ids=["sem_decisao", "com_decisao_aberta"])
def test_arquivar_ao_mesmo_tempo_que_lancam_decisao(engine, casa, com_decisao):  # noqa: F811
    """Em qualquer ordem, quem foi arquivado fica sem nada aberto. Reativado, aceita a decisão."""

    def preparar(arquivar_primeiro: bool):
        pessoa = casa.pessoa()
        if com_decisao:
            casa.decidir(pessoa, "celula")
        pedidos = [lambda: casa.arquivar(pessoa), lambda: casa.lancar(pessoa, "visitante")]
        return (*(pedidos if arquivar_primeiro else reversed(pedidos)), pessoa)

    vistos = set()
    for arquivar_primeiro in (True, False):
        for um, dois, pessoa in _encontros(engine, lambda p=arquivar_primeiro: preparar(p)):
            arquivou, lancou = (um, dois) if arquivar_primeiro else (dois, um)
            vistos.add((lancou.status_code, lancou.json().get("detail")))
            assert _status(arquivou) == [(200, "")]
            assert {status for *_, status in casa.fila(pessoa)} <= {"resolvido"}
            assert _executar(engine, "select count(*) from consolidacoes where pessoa_id = :p "
                             "and not concluida and abandonada_em is null", p=pessoa) == [(0,)]
    assert vistos == {
        (409, "Pessoa arquivada. Reative a pessoa antes de lançar a decisão."),
        (409, "Pessoa já possui uma consolidação em aberto") if com_decisao else (200, None),
    }
    assert _status(casa.reativar(pessoa), casa.lancar(pessoa, "visitante")) == [(200, "")] * 2


def test_excluir_a_igreja_espera_a_decisao_que_estao_lancando(engine, casa):  # noqa: F811
    """A exclusão trava a igreja e depois as pessoas; por isso a decisão também começa pela igreja."""

    def preparar():
        outra = _Casa(engine, casa.http)
        pessoa = outra.pessoa()
        return lambda: outra.lancar(pessoa, "visitante"), lambda: _delete(engine, outra.id, None)

    for lancou, _ in _encontros(engine, preparar):
        assert _status(lancou) == [(200, "")]
