"""O registro dos processos não guarda o endereço das chamadas a outros serviços.

Cada processo abre num Python novo e configura o registro como em produção. Só a rede é de
mentira, com dados inventados.
"""

from __future__ import annotations

import os
import subprocess
import sys

import pytest

_PROGRAMA = """
import importlib
import logging
import sys
from types import SimpleNamespace

import httpx

processo = importlib.import_module(sys.argv[1])


def trabalhar():
    rede = httpx.MockTransport(lambda _: httpx.Response(200))
    with httpx.Client(transport=rede) as cliente:
        cliente.get("https://provedor.example.invalid/dado-inventado")
    logging.getLogger("pastorai").info("linha do processo")
    logging.getLogger("httpx").warning("aviso da biblioteca")


if len(sys.argv) > 2:
    worker = SimpleNamespace(run=trabalhar, stop=lambda *_: None)
    setattr(processo, sys.argv[2], lambda **_: worker)
    processo.main()
else:
    trabalhar()
"""


@pytest.mark.parametrize("processo", [
    ("app.main",),
    ("app.workers.queue_worker", "QueueWorker"),
    ("app.workers.cron_worker", "CronWorker"),
    ("app.workers.broadcast_worker", "BroadcastWorker"),
], ids=["servidor", "fila", "cron", "envio_em_massa"])
def test_registro_nao_guarda_o_endereco_das_chamadas(processo) -> None:
    saida = subprocess.run(
        [sys.executable, "-s", "-c", _PROGRAMA, *processo],
        capture_output=True,
        text=True,
        timeout=60,
        env={**os.environ, "PYTHONPATH": os.pathsep.join(sys.path)},
    )

    assert saida.returncode == 0, saida.stderr
    assert "dado-inventado" not in saida.stderr + saida.stdout
    assert " INFO pastorai linha do processo\n" in saida.stderr
    assert " WARNING httpx aviso da biblioteca\n" in saida.stderr
