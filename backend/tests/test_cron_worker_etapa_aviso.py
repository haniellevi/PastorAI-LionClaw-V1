"""O aviso de falta de progresso do cron_worker diz em qual etapa do ciclo o worker estava.

Só dublês e dados inventados. O relógio de progresso é fictício; a thread do vigia, o `run()`,
o `tick()` e o formato de saída do `main()` são os de verdade.
"""

from __future__ import annotations

import logging
import os
import re
import subprocess
import sys
import threading
import time
from types import SimpleNamespace

import pytest

import app.workers.cron_worker as cw
from tests.test_cron_worker import _T0, FakeCronSession, _cron

MENSAGEM = "Cron worker stalled; heartbeat renewal stopped"
ETAPAS = {
    "limpeza",
    "verificacao_de_prazos",
    "rotinas",
    "cobranca",
    "fora_de_etapa",
    "indeterminada",
}
# Ponto do ciclo onde o dublê age -> etapa esperada no aviso.
PONTOS = {
    "purge": "limpeza",
    "abre_sessao": "fora_de_etapa",
    "sla": "verificacao_de_prazos",
    "cron": "rotinas",
    "billing": "cobranca",
    "fecha_sessao": "fora_de_etapa",
    "pausa": "fora_de_etapa",
}
DO_TICK = [ponto for ponto in PONTOS if ponto != "pausa"]


class Cenario:
    """CronWorker real; cada ponto do ciclo chama `acoes[ponto]()`, se houver."""

    def __init__(self, monkeypatch=None, *, tick_seconds: int = 1) -> None:
        self.t, self.acoes, self.estados = [0.0], {}, []
        self.avisou = threading.Event()
        self.aberturas = 0
        self.worker = cw.CronWorker(
            session_factory=self._sessao,
            engine=self,
            tick_seconds=tick_seconds,
            settings=SimpleNamespace(cron_tick_seconds=tick_seconds, redis_url=""),
            heartbeat_publisher=self._publica,
            progress_clock=lambda: self.t[0],
        )
        if monkeypatch is not None:
            self.liga(monkeypatch.setattr)

    def liga(self, troca) -> None:
        def purge(_sessao, now):
            self.passa_por("purge")
            return 0

        def sla(_s, _e, _n, *, session_factory, progress_callback):
            self.passa_por("sla")
            return 0

        def billing(_s, *, session_factory, progress_callback):
            self.passa_por("billing")
            return 0

        troca(cw, "mark_cross_tenant", lambda *_a, **_k: None)
        troca(cw, "purge_expired_flows", purge)
        troca(cw, "run_all_igrejas", sla)
        troca(cw, "run_pending_plan_changes", billing)
        troca(cw, "time", SimpleNamespace(sleep=lambda _s: self.passa_por("pausa")))

    def passa_por(self, ponto: str) -> None:
        self.acoes.get(ponto, lambda: None)()

    def _publica(self, estado: str, _ttl: int) -> None:
        self.estados.append(estado)
        if estado == "error":
            self.avisou.set()

    def _sessao(self):
        self.aberturas += 1
        sessao = FakeCronSession([_cron(acao="rodar_sla", frequencia="continuo")])
        sessao.commit = lambda: None
        if self.aberturas % 2:  # 1ª sessão de cada ciclo: purge; 2ª: compartilhada
            sessao.close = lambda: None
        else:
            sessao.close = lambda: self.passa_por("fecha_sessao")
            execute = sessao.execute

            def consulta_rotinas(statement, params=None):
                self.passa_por("cron")
                return execute(statement, params)

            sessao.execute = consulta_rotinas
            self.passa_por("abre_sessao")
        return sessao

    def run_for_igreja(self, *_a, **_k) -> list:
        pytest.fail("texto da rotina acionou o motor de SLA")

    def close(self) -> None:
        pass

    def trava(self) -> None:
        """Fica 31 s fictícios sem progresso, até a thread do vigia avisar."""
        self.t[0] += cw.WORKER_HEARTBEAT_TTL_SECONDS + 1
        assert self.avisou.wait(10), "o vigia não percebeu a parada"

    def observa(self) -> None:
        """Uma conferência do vigia neste ponto exato, já sem progresso há 31 s."""
        self.t[0] += cw.WORKER_HEARTBEAT_TTL_SECONDS + 1
        assert self.worker._heartbeat_once() is False  # noqa: SLF001


@pytest.fixture
def vigia_rapido(monkeypatch):
    # Só a espera real da thread encolhe; o limite de 30 s continua, no relógio fictício.
    monkeypatch.setattr(cw, "WORKER_HEARTBEAT_SECONDS", 0.01)


def _avisos(caplog) -> list[str]:
    return [r.getMessage() for r in caplog.records if MENSAGEM in r.getMessage()]


def _aviso(etapa: str) -> str:
    return f"{MENSAGEM} etapa={etapa}"


# --------------------------------------------------------------------------- travamento
@pytest.mark.parametrize("ponto", PONTOS)
def test_travamento_informa_a_etapa_em_curso(ponto, monkeypatch, caplog, vigia_rapido) -> None:
    c = Cenario(monkeypatch)
    c.acoes[ponto] = c.trava

    c.worker.run()

    assert _avisos(caplog) == [_aviso(PONTOS[ponto])]


@pytest.mark.parametrize(
    "ponto,estados",
    [(p, ["running", "error", "ready", "stopped"]) for p in DO_TICK[:-1]]
    + [
        ("fecha_sessao", ["running", "error", "error", "stopped"]),
        ("pausa", ["running", "ready", "error", "stopped"]),
    ],
)
def test_encerramento_e_nivel_do_aviso_nao_mudam(
    ponto, estados, monkeypatch, caplog, vigia_rapido
) -> None:
    c = Cenario(monkeypatch)
    c.acoes[ponto] = c.trava

    c.worker.run()

    assert c.estados == estados
    assert c.worker._running is False  # noqa: SLF001
    assert not c.worker._heartbeat_thread.is_alive()  # noqa: SLF001
    (aviso,) = [r for r in caplog.records if MENSAGEM in r.getMessage()]
    assert aviso.getMessage().startswith(MENSAGEM)
    assert (aviso.levelno, aviso.name) == (logging.ERROR, "pastorai.cron_worker")


def test_registrar_a_etapa_nao_conta_como_progresso(monkeypatch) -> None:
    c = Cenario(monkeypatch)
    marcas: list[float] = []
    registra = c.worker._record_progress  # noqa: SLF001
    monkeypatch.setattr(c.worker, "_record_progress", lambda: (marcas.append(1), registra()))

    def confere() -> None:
        c.t[0] += 5
        antes = c.worker._last_progress_at  # noqa: SLF001
        assert c.t[0] - antes == 5  # só as marcas que já existiam renovam

    c.acoes = {p: confere for p in ("sla", "cron", "billing", "fecha_sessao")}
    c.worker.tick(now=_T0)
    # Purge, SLA, 2 da inspeção de rotinas, fim de rotinas e billing.
    assert len(marcas) == 6


# --------------------------------------------------------------------------- troca de etapa
def test_aviso_acompanha_a_troca_de_etapa_em_ciclos_seguidos(monkeypatch, caplog) -> None:
    c = Cenario(monkeypatch)
    c.acoes = {p: c.observa for p in DO_TICK}

    for _ in range(2):  # o 2º ciclo não herda nada do 1º
        c.worker.tick(now=_T0)
        c.observa()

    um_ciclo = [_aviso(PONTOS[p]) for p in DO_TICK] + [_aviso("fora_de_etapa")]
    assert _avisos(caplog) == um_ciclo * 2


# --------------------------------------------------------------------------- exceções
@pytest.mark.parametrize("ponto", ["abre_sessao", "sla", "cron", "fecha_sessao"])
def test_excecao_que_derruba_o_ciclo_nao_deixa_etapa_antiga(ponto, monkeypatch, caplog) -> None:
    c = Cenario(monkeypatch)

    def falha() -> None:
        raise RuntimeError("falha inventada")

    c.acoes[ponto] = falha
    with pytest.raises(RuntimeError):
        c.worker.tick(now=_T0)
    c.observa()

    assert _avisos(caplog) == [_aviso("fora_de_etapa")]


@pytest.mark.parametrize(
    "ponto,seguinte",
    [("purge", "abre_sessao"), ("purge", "sla"), ("billing", "fecha_sessao")],
)
def test_excecao_contida_nao_deixa_etapa_antiga(ponto, seguinte, monkeypatch, caplog) -> None:
    c = Cenario(monkeypatch)

    def falha() -> None:
        raise RuntimeError("falha inventada")

    c.acoes = {ponto: falha, seguinte: c.observa}
    c.worker.tick(now=_T0)

    assert _avisos(caplog) == [_aviso(PONTOS[seguinte])]


def test_ciclo_que_falha_e_pausa_que_trava_informa_fora_de_etapa(
    monkeypatch, caplog, vigia_rapido
) -> None:
    c = Cenario(monkeypatch)

    def falha() -> None:
        raise RuntimeError("falha inventada")

    def trava_na_pausa() -> None:
        c.avisou.clear()  # o "error" anterior é o do ciclo que falhou
        c.trava()

    c.acoes = {"sla": falha, "pausa": trava_na_pausa}
    c.worker.run()

    assert _avisos(caplog) == [_aviso("fora_de_etapa")]


def test_nova_execucao_nao_herda_etapa_de_saida_abrupta(monkeypatch, caplog, vigia_rapido) -> None:
    c = Cenario(monkeypatch)

    def sai() -> None:
        raise SystemExit

    c.acoes["purge"] = sai
    with pytest.raises(SystemExit):
        c.worker.run()
    c.acoes.clear()

    # A conferência acontece antes de o novo ciclo entrar em qualquer etapa.
    monkeypatch.setattr(c.worker, "tick", lambda: c.trava() or dict.fromkeys(
        ("sla_handled", "crons_run", "plan_changes_completed", "oauth_flows_purged"), 0))
    c.worker.run()

    assert _avisos(caplog) == [_aviso("fora_de_etapa")]


# --------------------------------------------------------------------------- concorrência
def test_etapa_que_muda_durante_a_conferencia_sai_indeterminada(monkeypatch, caplog) -> None:
    c = Cenario(monkeypatch)
    parado, conferindo, trocou = (threading.Event() for _ in range(3))
    original = c.worker._progress_stale  # noqa: SLF001

    def confere_e_perde_a_vez() -> bool:
        velho = original()
        conferindo.set()
        assert trocou.wait(10)
        return velho

    monkeypatch.setattr(c.worker, "_progress_stale", confere_e_perde_a_vez)

    def na_verificacao() -> None:
        c.t[0] += 31
        parado.set()
        assert conferindo.wait(10)

    c.acoes = {"sla": na_verificacao, "cron": lambda: (trocou.set(), vigia.join(10))}
    vigia = threading.Thread(
        target=lambda: (parado.wait(10), c.worker._heartbeat_once()),  # noqa: SLF001
        daemon=True,
    )
    vigia.start()
    c.worker.tick(now=_T0)

    assert _avisos(caplog) == [_aviso("indeterminada")]


def test_vigia_concorrente_nunca_informa_etapa_errada(monkeypatch, caplog) -> None:
    c = Cenario(monkeypatch)
    # (nº da passagem, etapa real) escrito pela thread principal; None = em transição.
    real: list[tuple[int, str | None]] = [(0, None)]
    fim, erros, conferidas = threading.Event(), [], set()
    local = threading.local()

    def marca(ponto: str):
        def dentro() -> None:
            n = real[0][0] + 1
            real[0] = (n, PONTOS[ponto])
            time.sleep(0.0002)  # cede a vez ao vigia dentro da etapa
            real[0] = (n, None)

        return dentro

    c.acoes = {p: marca(p) for p in DO_TICK}
    monkeypatch.setattr(c.worker, "_progress_stale", lambda: True)
    monkeypatch.setattr(
        cw,
        "logger",
        SimpleNamespace(
            error=lambda modelo, *a: setattr(local, "linha", modelo % a),
            debug=lambda *_a: None,
            info=lambda *_a: None,
            exception=lambda *_a: None,
            warning=lambda *_a: None,
        ),
    )

    def vigia() -> None:
        while not fim.is_set():
            antes = real[0]
            c.worker._heartbeat_once()  # noqa: SLF001
            etapa = local.linha.removeprefix(f"{MENSAGEM} etapa=")
            parada = antes[1] is not None and real[0] == antes  # mesma etapa do início ao fim
            if etapa not in ETAPAS or (parada and etapa != antes[1]):
                erros.append((antes, etapa))
            elif parada:
                conferidas.add(etapa)

    threads = [threading.Thread(target=vigia, daemon=True) for _ in range(3)]
    intervalo = sys.getswitchinterval()
    sys.setswitchinterval(1e-5)  # troca de thread muito mais frequente que o normal
    try:
        [t.start() for t in threads]
        for _ in range(100):
            c.worker.tick(now=_T0)
    finally:
        fim.set()
        [t.join(10) for t in threads]
        sys.setswitchinterval(intervalo)

    assert erros == []
    assert conferidas == ETAPAS - {"indeterminada"}  # o vigia de fato olhou dentro de cada uma


def test_workers_simultaneos_nao_misturam_etapas(caplog, monkeypatch, vigia_rapido) -> None:
    a, b = Cenario(tick_seconds=1), Cenario(tick_seconds=1)
    atual = threading.local()
    juntos = threading.Barrier(2)

    # As funções do módulo são compartilhadas; cada thread fala com o próprio cenário.
    a.liga(monkeypatch.setattr)
    for nome, ponto in (("run_all_igrejas", "sla"), ("run_pending_plan_changes", "billing")):
        monkeypatch.setattr(cw, nome, lambda *_a, p=ponto, **_k: atual.c.passa_por(p) or 0)
    monkeypatch.setattr(cw, "purge_expired_flows", lambda *_a, **_k: 0)
    a.acoes["sla"] = lambda: (juntos.wait(10), a.trava())
    b.acoes["billing"] = lambda: (juntos.wait(10), b.trava())

    def roda(c: Cenario) -> None:
        atual.c = c
        c.worker.run()

    threads = [threading.Thread(target=roda, args=(c,), daemon=True) for c in (a, b)]
    [t.start() for t in threads]
    [t.join(20) for t in threads]

    assert sorted(_avisos(caplog)) == [_aviso("cobranca"), _aviso("verificacao_de_prazos")]


# --------------------------------------------------------------------------- saída real
_PROGRAMA = """
import sys
import app.workers.cron_worker as cw
from tests.test_cron_worker_etapa_aviso import Cenario

cw.WORKER_HEARTBEAT_SECONDS = 0.01
c = Cenario()
c.liga(setattr)
segredo = "Fulana Inventada +5500000000000 token-inventado"


def trava():
    contexto = segredo
    c.trava()


c.acoes[sys.argv[1]] = trava
cw.CronWorker = lambda: c.worker
cw.main()
"""


@pytest.mark.parametrize("ponto", PONTOS)
def test_categoria_chega_a_saida_real_do_main(ponto) -> None:
    saida = subprocess.run(
        [sys.executable, "-s", "-c", _PROGRAMA, ponto],
        capture_output=True,
        text=True,
        timeout=60,
        env={**os.environ, "PYTHONPATH": os.pathsep.join(sys.path)},
    )

    assert saida.returncode == 0, saida.stderr
    (linha,) = [li for li in saida.stderr.splitlines() if MENSAGEM in li]
    assert re.fullmatch(
        r"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d,\d{3} ERROR pastorai\.cron_worker "
        + re.escape(_aviso(PONTOS[ponto])),
        linha,
    )
    for inventado in ("Fulana", "+55", "token-inventado"):
        assert inventado not in saida.stderr + saida.stdout
