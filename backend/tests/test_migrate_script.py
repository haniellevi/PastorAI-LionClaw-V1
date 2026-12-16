"""scripts/migrate.py: aplicador simples de migrations do MVP (sem banco real)."""

from __future__ import annotations

import pytest

from scripts import migrate


# Migration NÃO protegida, conhecida e estável (caminho legado do runner).
OUTRA = "20261204_120000_responsabilidades_retificacao.sql"


class _Cur:
    def __init__(self, conn) -> None:
        self.conn = conn
        self._rows: list = []

    def __enter__(self):
        return self

    def __exit__(self, *exc) -> None:
        pass

    def execute(self, sql, params=None) -> None:
        self.conn.executed.append(sql)
        if self.conn.fail_on and self.conn.fail_on in sql:
            raise _PgError(self.conn.fail_pgcode)
        if sql.startswith("SELECT to_regclass"):
            self._rows = [("public.schema_migrations",)]
        elif sql.startswith("SELECT name FROM"):
            self._rows = [(n,) for n in self.conn.applied]
        elif sql.startswith("INSERT INTO"):
            self.conn.pending_names.add(params[0])
        elif sql.startswith("SELECT current_setting"):
            self._rows = [self.conn.settings]
        elif sql.startswith("SELECT pg_backend_pid"):
            self._rows = [(self.conn.pid, self.conn.xid)]
        elif sql.startswith("SELECT pg_current_xact_id"):
            self._rows = [(self.conn.xid_end or self.conn.xid,)]

    def fetchone(self):
        return self._rows[0]

    def fetchall(self):
        return list(self._rows)


class _PgError(RuntimeError):
    def __init__(self, pgcode=None) -> None:
        super().__init__("falha simulada")
        self.pgcode = pgcode


class _Conn:
    """Dublê offline: INSERT só vale no ledger depois do COMMIT."""

    def __init__(self, applied=(), fail_on=None, **kw) -> None:
        self.applied = set(applied)
        self.pending_names: set[str] = set()
        self.executed: list[str] = []
        self.fail_on = fail_on
        self.fail_pgcode = kw.get("fail_pgcode")
        self.settings = kw.get(
            "settings", ("2s", "30s", "30s", "pastorai-migrate-cap55b")
        )
        self.pid = kw.get("pid", 4242)
        self.xid = kw.get("xid", "987654")
        self.xid_end = kw.get("xid_end")
        self.fail_commit = kw.get("fail_commit", False)
        self.fail_rollback = kw.get("fail_rollback", False)
        self.commits = self.rollbacks = 0
        self.autocommit = kw.get("autocommit", False)

    def cursor(self):
        return _Cur(self)

    def commit(self) -> None:
        self.commits += 1
        if self.fail_commit and self.pending_names:
            raise ConnectionError("conexão caiu durante o COMMIT")
        self.applied |= self.pending_names
        self.pending_names.clear()

    def rollback(self) -> None:
        self.rollbacks += 1
        if self.fail_rollback:
            raise ConnectionError("conexão caiu no rollback")
        self.pending_names.clear()


def test_pendentes_em_ordem_de_nome() -> None:
    files = ["0001_a.sql", "20260101_000000_b.sql", "20260201_000000_c.sql"]
    assert migrate.pending(files, {"0001_a.sql"}) == files[1:]


def test_lista_so_sql_do_topo_da_pasta() -> None:
    files = migrate.migration_files()
    assert files == sorted(files)
    assert all(name.endswith(".sql") and "/" not in name for name in files)
    assert "0001_extensions_and_enums.sql" in files


def test_apply_exige_yes() -> None:
    with pytest.raises(SystemExit):
        migrate.main(["apply", "0001_extensions_and_enums.sql"])


def test_apply_registra_no_ledger_na_mesma_transacao() -> None:
    name = OUTRA
    conn = _Conn()
    assert migrate.cmd_apply(conn, name, transactional=True) == 0
    assert name in conn.applied
    assert conn.autocommit is False
    assert conn.rollbacks == 0


def test_apply_recusa_migration_ja_aplicada() -> None:
    name = migrate.migration_files()[0]
    with pytest.raises(SystemExit):
        migrate.cmd_apply(_Conn(applied={name}), name, transactional=True)


def test_apply_recusa_caminho_fora_da_pasta() -> None:
    with pytest.raises(SystemExit):
        migrate.cmd_apply(_Conn(), "../README.md", transactional=True)


def test_falha_faz_rollback_e_nao_registra() -> None:
    name = OUTRA
    sql = (migrate.MIGRATIONS_DIR / name).read_text(encoding="utf-8")
    conn = _Conn(fail_on=sql[:40])
    with pytest.raises(RuntimeError):
        migrate.cmd_apply(conn, name, transactional=True)
    assert conn.rollbacks == 1
    assert name not in conn.applied


def test_remove_so_o_begin_commit_externo() -> None:
    sql = "-- cabeçalho\nbegin;\ncreate table t (id int);\ncommit;\n-- fim\n"
    out = migrate.strip_outer_transaction(sql)
    assert "begin;" not in out.lower() and "commit;" not in out.lower()
    assert "create table t" in out


def test_sem_wrapper_fica_igual() -> None:
    sql = "create index concurrently i on t (id);\n"
    assert migrate.strip_outer_transaction(sql).strip() == sql.strip()


def test_recusa_commit_no_meio() -> None:
    with pytest.raises(ValueError):
        migrate.strip_outer_transaction("begin;\nselect 1;\ncommit;\nselect 2;\n")


def test_todas_as_migrations_do_catalogo_sao_executaveis_pelo_runner() -> None:
    for name in migrate.migration_files():
        migrate.strip_outer_transaction(
            (migrate.MIGRATIONS_DIR / name).read_text(encoding="utf-8")
        )


def test_migrations_pausadas_ficam_fora_e_sao_recusadas() -> None:
    pausadas = [
        p.name for p in migrate.MIGRATIONS_DIR.glob("*.sql") if migrate.is_paused(p)
    ]
    assert pausadas, "esperava as migrations E4B/consentimento marcadas"
    assert not set(pausadas) & set(migrate.migration_files())
    with pytest.raises(SystemExit):
        migrate.cmd_apply(_Conn(), pausadas[0], transactional=True)


def test_apply_executa_sem_o_wrapper_externo() -> None:
    name = next(
        n
        for n in migrate.migration_files()
        if (migrate.MIGRATIONS_DIR / n).read_text(encoding="utf-8").lower().count("begin;")
    )
    conn = _Conn()
    migrate.cmd_apply(conn, name, transactional=True)
    executed_sql = conn.executed[2]  # to_regclass, select ledger, migration
    assert not any(
        line.strip().lower() in {"begin;", "commit;"} for line in executed_sql.splitlines()
    )


# --- P0: travas da migration consolidacao_convites -------------------------

G = migrate.GUARDED_MIGRATION
LOCKS = [
    f"LOCK TABLE {t} IN SHARE ROW EXCLUSIVE MODE NOWAIT"
    for t in ("public.igrejas", "public.consolidacoes", "public.app_users")
]


def _guarded_sql() -> str:
    return migrate.strip_outer_transaction(
        (migrate.MIGRATIONS_DIR / G).read_text(encoding="utf-8")
    )


def test_outra_e_g_sao_fixas_e_distintas() -> None:
    files = migrate.migration_files()
    assert G == "20261204_210000_consolidacao_convites.sql"
    assert G in files and OUTRA in files and OUTRA != G
    assert not migrate.is_paused(migrate.MIGRATIONS_DIR / OUTRA)


def test_guarda_vale_so_para_o_nome_literal() -> None:
    outra = OUTRA
    conn = _Conn()
    assert migrate.cmd_apply(conn, outra, transactional=True) == 0
    assert not any(
        s.startswith(("SET LOCAL", "LOCK TABLE", "SELECT pg_")) for s in conn.executed
    )


def test_guarda_ordem_e_mesma_transacao(capsys) -> None:
    conn = _Conn()
    assert migrate.cmd_apply(conn, G, transactional=True) == 0
    ex = conn.executed
    assert ex[:2] == ["SELECT to_regclass(%s)", "SELECT name FROM public.schema_migrations"]
    tx = ex[2:]
    assert tx[:4] == [
        "SET LOCAL lock_timeout = '2s'",
        "SET LOCAL statement_timeout = '30s'",
        "SET LOCAL idle_in_transaction_session_timeout = '30s'",
        "SET LOCAL application_name = 'pastorai-migrate-cap55b'",
    ]
    assert tx[4].startswith("SELECT current_setting")
    assert tx[4].count("current_setting(%s)") == 4
    assert tx[5] == "SELECT pg_backend_pid(), pg_current_xact_id()::text"
    assert tx[6:9] == LOCKS
    assert tx[9] == _guarded_sql()
    assert tx[10].startswith("INSERT INTO public.schema_migrations")
    assert tx[11] == "SELECT pg_current_xact_id()::text"
    # commit preliminar (linha 118) + commit único de DDL+ledger
    assert conn.commits == 2 and conn.rollbacks == 0 and conn.autocommit is False
    assert G in conn.applied
    err = capsys.readouterr().err
    assert "recibo: migration=" + G + " pid=4242 xid=987654" in err
    assert "postgres" not in err.lower() and "://" not in err


def test_guarda_recibo_sai_antes_dos_locks(capsys, monkeypatch) -> None:
    ordem: list[str] = []
    conn = _Conn()
    real_execute = _Cur.execute

    def spy(self, sql, params=None):
        if sql.startswith("LOCK TABLE"):
            ordem.append("lock:" + str("recibo:" in capsys.readouterr().err))
        return real_execute(self, sql, params)

    monkeypatch.setattr(_Cur, "execute", spy)
    migrate.cmd_apply(conn, G, transactional=True)
    assert ordem[0] == "lock:True"


def test_guarda_recusa_no_transaction_antes_de_tocar_no_banco() -> None:
    conn = _Conn()
    with pytest.raises(SystemExit, match="no-transaction"):
        migrate.cmd_apply(conn, G, transactional=False)
    assert conn.executed == [] and conn.commits == 0


class _ConnectSentinel(BaseException):
    """Herda de BaseException: nenhum `except Exception` consegue engoli-la."""


def _sentinel_connect(calls: list):
    def _connect():
        calls.append(1)
        raise _ConnectSentinel("_connect não podia ter sido chamado")

    return _connect


def test_guarda_recusa_no_transaction_na_cli_antes_de_conectar(monkeypatch, capsys) -> None:
    calls: list = []
    monkeypatch.setattr(migrate, "_connect", _sentinel_connect(calls))
    with pytest.raises(SystemExit) as info:
        migrate.main(["apply", G, "--yes", "--no-transaction"])
    assert info.value.code == 2
    assert calls == []
    assert "--no-transaction é proibido" in capsys.readouterr().err


def test_cli_sem_guarda_ainda_conecta_para_outras_migrations(monkeypatch) -> None:
    calls: list = []
    monkeypatch.setattr(migrate, "_connect", _sentinel_connect(calls))
    outra = OUTRA
    with pytest.raises(_ConnectSentinel):
        migrate.main(["apply", outra, "--yes", "--no-transaction"])
    with pytest.raises(_ConnectSentinel):
        migrate.main(["apply", G, "--yes"])
    assert calls == [1, 1]


def test_guarda_falha_fechado_com_autocommit() -> None:
    conn = _Conn(autocommit=True)
    with pytest.raises(SystemExit, match="autocommit"):
        migrate.cmd_apply(conn, G, transactional=True)
    assert not any(s.startswith(("SET LOCAL", "LOCK")) for s in conn.executed)
    assert G not in conn.applied


def test_guarda_mantem_checagem_de_ledger() -> None:
    conn = _Conn(applied={G})
    with pytest.raises(SystemExit, match="já está registrada"):
        migrate.cmd_apply(conn, G, transactional=True)
    assert not any(s.startswith(("SET LOCAL", "LOCK")) for s in conn.executed)


@pytest.mark.parametrize(
    "settings",
    [
        ("0", "30s", "30s", "pastorai-migrate-cap55b"),
        ("2s", "0", "30s", "pastorai-migrate-cap55b"),
        ("2s", "30s", "0", "pastorai-migrate-cap55b"),
        ("2s", "30s", "1h", "pastorai-migrate-cap55b"),
        ("2s", "30s", "30s", "psql"),
        ("2s", "30s", "30s"),
    ],
)
def test_guarda_configuracao_invalida_aborta_antes_dos_locks(settings) -> None:
    conn = _Conn(settings=settings)
    with pytest.raises(RuntimeError, match="limites"):
        migrate.cmd_apply(conn, G, transactional=True)
    assert not any(s.startswith("LOCK") for s in conn.executed)
    assert conn.rollbacks == 1 and G not in conn.applied


@pytest.mark.parametrize(
    "pid,xid",
    [(0, "5"), (-1, "5"), (True, "5"), ("12", "5"), (7, None), (7, ""), (7, "0"),
     (7, "-3"), (7, "1e3"), (7, "١٢"), (7, 55)],
)
def test_guarda_pid_ou_xid_invalido_aborta_antes_dos_locks(pid, xid, capsys) -> None:
    conn = _Conn(pid=pid, xid=xid)
    with pytest.raises(RuntimeError, match="pid/xid"):
        migrate.cmd_apply(conn, G, transactional=True)
    assert not any(s.startswith("LOCK") for s in conn.executed)
    assert conn.rollbacks == 1 and G not in conn.applied
    assert "recibo:" not in capsys.readouterr().err


@pytest.mark.parametrize("tabela", ["public.igrejas", "public.consolidacoes", "public.app_users"])
def test_guarda_nowait_55p03_nao_aplica_e_nao_tenta_de_novo(tabela, capsys) -> None:
    conn = _Conn(fail_on=f"LOCK TABLE {tabela} ", fail_pgcode="55P03")
    with pytest.raises(_PgError):
        migrate.cmd_apply(conn, G, transactional=True)
    locks = [s for s in conn.executed if s.startswith("LOCK")]
    assert locks == LOCKS[: LOCKS.index(f"LOCK TABLE {tabela} IN SHARE ROW EXCLUSIVE MODE NOWAIT") + 1]
    assert _guarded_sql() not in conn.executed
    assert conn.rollbacks == 1 and conn.commits == 1 and G not in conn.applied
    err = capsys.readouterr().err
    assert "55P03" in err and "rollback confirmado" in err


@pytest.mark.parametrize(
    "ponto", ["SET LOCAL statement_timeout", "SET LOCAL idle_in_transaction_session_timeout",
              "SELECT current_setting", "SELECT pg_backend_pid",
              "-- CAP55b", "INSERT INTO", "SELECT pg_current_xact_id()::text"],
)
def test_guarda_falha_antes_do_commit_faz_rollback(ponto) -> None:
    conn = _Conn(fail_on=ponto)
    with pytest.raises(_PgError):
        migrate.cmd_apply(conn, G, transactional=True)
    assert conn.rollbacks == 1 and conn.commits == 1 and G not in conn.applied


@pytest.mark.parametrize("fail_rollback", [False, True])
def test_guarda_xid_divergente_e_resultado_incerto(fail_rollback, capsys) -> None:
    conn = _Conn(xid_end="111", fail_rollback=fail_rollback)
    with pytest.raises(RuntimeError, match="xid original=987654 xid final=111"):
        migrate.cmd_apply(conn, G, transactional=True)
    assert conn.rollbacks == 1 and conn.commits == 1 and G not in conn.applied
    err = capsys.readouterr().err
    assert "RESULTADO INCERTO" in err and "xid original=987654" in err
    assert "não presuma aborto nem aplicação" in err and "não reexecute" in err
    rb = "NÃO confirmado (ConnectionError)" if fail_rollback else "rollback da transação atual confirmado"
    assert rb in err
    for proibido in ("não aplicada", "sem retry", "rollback confirmado;", "tente"):
        assert proibido not in err


def test_guarda_rollback_que_falha_nao_mascara_a_causa(capsys) -> None:
    conn = _Conn(fail_on="LOCK TABLE public.consolidacoes", fail_pgcode="55P03", fail_rollback=True)
    with pytest.raises(_PgError) as info:
        migrate.cmd_apply(conn, G, transactional=True)
    assert info.value.pgcode == "55P03"
    err = capsys.readouterr().err
    assert "rollback NÃO confirmado" in err and "não presuma aborto" in err
    assert "xid=987654" in err and "rollback confirmado" not in err


def test_guarda_commit_incerto_nao_faz_rollback_nem_presume_aborto(capsys) -> None:
    conn = _Conn(fail_commit=True)
    with pytest.raises(ConnectionError):
        migrate.cmd_apply(conn, G, transactional=True)
    assert conn.rollbacks == 0 and conn.commits == 2
    err = capsys.readouterr().err
    assert "COMMIT INCERTO" in err and "xid=987654" in err
    assert "não presuma aborto" in err and "não reexecute" in err


def test_guarda_interrupcao_do_cliente_faz_rollback(monkeypatch) -> None:
    conn = _Conn()
    real_execute = _Cur.execute

    def boom(self, sql, params=None):
        if sql.startswith("LOCK TABLE public.app_users"):
            raise KeyboardInterrupt
        return real_execute(self, sql, params)

    monkeypatch.setattr(_Cur, "execute", boom)
    with pytest.raises(KeyboardInterrupt):
        migrate.cmd_apply(conn, G, transactional=True)
    assert conn.rollbacks == 1 and G not in conn.applied


def test_guarda_sem_retry_uma_unica_tentativa() -> None:
    conn = _Conn(fail_on="LOCK TABLE public.igrejas", fail_pgcode="55P03")
    with pytest.raises(_PgError):
        migrate.cmd_apply(conn, G, transactional=True)
    assert sum(s.startswith("SET LOCAL lock_timeout") for s in conn.executed) == 1
    assert sum(s.startswith("LOCK TABLE public.igrejas") for s in conn.executed) == 1


# Processo curto e isolado: a suíte já carrega `app` (conftest) e `psycopg2`
# (testes de migration) na coleta, então `sys.modules` do pytest não prova nada.
# O filho bloqueia import de app/psycopg2 (e submódulos) e qualquer conexão de
# socket ANTES do syscall, carrega o runner e roda cmd_apply com dublê.
_ISOLADO = r"""
import json, socket, sys
sys.path.insert(0, sys.argv[1])
PROIBIDOS = ("app", "psycopg2", "psycopg")
proibido = lambda n: any(n == p or n.startswith(p + ".") for p in PROIBIDOS)
imports, conexoes = [], []
pre = sorted(n for n in sys.modules if proibido(n))

class _Bloqueio:
    def find_spec(self, name, path=None, target=None):
        if proibido(name):
            imports.append(name)
            raise ImportError("bloqueado: " + name)
        return None

sys.meta_path.insert(0, _Bloqueio())

def _sem_rede(destino):
    conexoes.append(repr(tuple(destino)))
    raise PermissionError("conexão bloqueada no teste")

socket.socket.connect = socket.socket.connect_ex = lambda s, d: _sem_rede(d)
socket.create_connection = lambda d, *a, **k: _sem_rede(d)

class Cur:
    def __init__(s, c): s.c, s.rows = c, []
    def __enter__(s): return s
    def __exit__(s, *e): pass
    def execute(s, sql, params=None):
        s.c.sql.append(sql)
        if sql.startswith("SELECT to_regclass"): s.rows = [("x",)]
        elif sql.startswith("SELECT name FROM"): s.rows = []
        elif sql.startswith("SELECT current_setting"):
            s.rows = [("2s", "30s", "30s", "pastorai-migrate-cap55b")]
        elif sql.startswith("SELECT pg_backend_pid"): s.rows = [(7, "11")]
        elif sql.startswith("SELECT pg_current_xact_id"): s.rows = [("11",)]
    def fetchone(s): return s.rows[0]
    def fetchall(s): return list(s.rows)

class Conn:
    autocommit = False
    def __init__(s): s.sql, s.commits = [], 0
    def cursor(s): return Cur(s)
    def commit(s): s.commits += 1
    def rollback(s): pass

erro = None
try:
    from scripts import migrate
    for sonda in sys.argv[2:]:
        if sonda == "import":
            __import__("psycopg2.extensions")
        elif sonda == "import-app":
            __import__("app.db")
        elif sonda == "conexao":
            socket.create_connection(("192.0.2.1", 5432), timeout=0.01)
        elif sonda == "connect-env":
            migrate._connect()
    conn = Conn()
    migrate.cmd_apply(conn, migrate.GUARDED_MIGRATION, transactional=True)
    assert conn.commits >= 1 and any("NOWAIT" in q for q in conn.sql)
except BaseException as exc:
    erro = type(exc).__name__
print(json.dumps({"pre": pre, "imports": imports, "conexoes": conexoes,
                  "carregados": sorted(n for n in sys.modules if proibido(n)),
                  "erro": erro}))
"""


def _rodar_isolado(*sondas: str, env_extra: dict | None = None) -> dict:
    import json
    import pathlib
    import subprocess
    import sys

    backend = str(pathlib.Path(migrate.__file__).resolve().parent.parent)
    env = {"PATH": "/usr/bin:/bin", "PYTHONDONTWRITEBYTECODE": "1", **(env_extra or {})}
    out = subprocess.run(
        [sys.executable, "-I", "-c", _ISOLADO, backend, *sondas],
        capture_output=True, text=True, timeout=60, env=env, check=True,
    )
    return json.loads(out.stdout.strip().splitlines()[-1])


def test_guarda_nao_importa_driver_real() -> None:
    # Vale mesmo com app/psycopg2 já carregados no processo do pytest: o filho
    # começa limpo ("pre" vazio) e não herda sys.modules.
    r = _rodar_isolado()
    assert r == {"pre": [], "imports": [], "conexoes": [], "carregados": [], "erro": None}


@pytest.mark.parametrize(
    ("sonda", "env_extra", "campo", "esperado"),
    [
        ("import", None, "imports", ["psycopg2"]),
        ("import-app", None, "imports", ["app"]),
        ("conexao", None, "conexoes", ["('192.0.2.1', 5432)"]),
        ("connect-env", {"MIGRATION_DATABASE_URL": "postgresql://ficticio@192.0.2.1/x"},
         "imports", ["psycopg2"]),
    ],
)
def test_guarda_isolamento_detecta_import_e_conexao(sonda, env_extra, campo, esperado) -> None:
    r = _rodar_isolado(sonda, env_extra=env_extra)
    assert r[campo] == esperado
    assert r["erro"] in {"ImportError", "ModuleNotFoundError", "PermissionError"}
    assert r["carregados"] == [] and r["pre"] == []
