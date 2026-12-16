#!/usr/bin/env python3
"""Aplicador simples de migrations (processo do MVP, docs/ops/MVP-PLANO-SIMPLIFICACAO.md §3.4).

    MIGRATION_DATABASE_URL=... python scripts/migrate.py status
    MIGRATION_DATABASE_URL=... python scripts/migrate.py apply 20261001_120000_slug.sql --yes

Regras:
- a URL vem só da variável de ambiente (nunca por argumento, nunca impressa);
- `apply` aplica UM arquivo por vez, dentro de uma transação, e registra o nome em
  `public.schema_migrations` na mesma transação; exige `--yes`;
- `--no-transaction` só para arquivos com `CREATE INDEX CONCURRENTLY`;
- em PROD: faça backup antes (runbook) e anote a aplicação no registro da fatia.
"""

from __future__ import annotations

import argparse
import os
import pathlib
import re
import sys

MIGRATIONS_DIR = pathlib.Path(__file__).resolve().parent.parent / "migrations"
DATABASE_URL_ENV = "MIGRATION_DATABASE_URL"
LEDGER = "public.schema_migrations"
# Migrations de frentes pausadas (governança E4B/consentimento) trazem este
# marcador no cabeçalho: ficam fora de `status` e `apply` até a Fase 5.
PAUSED_MARKER = "OPERATIONAL_AUTHORIZATION=BLOCKED"
_TX_LINE = re.compile(r"^\s*(begin|commit|rollback|start\s+transaction)\s*;\s*$", re.I)
# P0: travas extras SÓ para esta migration (valores provisórios, não ratificados).
GUARDED_MIGRATION = "20261204_210000_consolidacao_convites.sql"
GUARDED_SETTINGS = (
    ("lock_timeout", "2s"),
    ("statement_timeout", "30s"),
    ("idle_in_transaction_session_timeout", "30s"),
    ("application_name", "pastorai-migrate-cap55b"),
)
GUARDED_LOCKS = ("public.igrejas", "public.consolidacoes", "public.app_users")


def is_paused(path: pathlib.Path) -> bool:
    return PAUSED_MARKER in path.read_text(encoding="utf-8")


def migration_files(directory: pathlib.Path = MIGRATIONS_DIR) -> list[str]:
    """Arquivos .sql do topo da pasta, em ordem de nome (= ordem de aplicação),
    sem as migrations pausadas."""
    return sorted(
        p.name for p in directory.glob("*.sql") if p.is_file() and not is_paused(p)
    )


def strip_outer_transaction(sql: str) -> str:
    """Remove o `begin;`/`commit;` externo para o runner controlar a transação.

    Assim a migration e o registro no ledger são confirmados juntos. Qualquer
    outro controle de transação no arquivo é recusado.
    """
    lines = sql.splitlines()

    def _is_code(line: str) -> bool:
        stripped = line.strip()
        return bool(stripped) and not stripped.startswith("--")

    code_idx = [i for i, line in enumerate(lines) if _is_code(line)]
    if code_idx:
        first, last = code_idx[0], code_idx[-1]
        if (
            first != last
            and re.match(r"^\s*begin\s*;\s*$", lines[first], re.I)
            and re.match(r"^\s*commit\s*;\s*$", lines[last], re.I)
        ):
            lines = lines[:first] + lines[first + 1 : last] + lines[last + 1 :]
    if any(_TX_LINE.match(line) for line in lines):
        raise ValueError("controle de transação no meio da migration")
    return "\n".join(lines) + "\n"


def pending(files: list[str], applied: set[str]) -> list[str]:
    return [name for name in files if name not in applied]


def _connect():
    url = os.environ.get(DATABASE_URL_ENV, "").strip()
    if not url:
        sys.exit(f"defina {DATABASE_URL_ENV}")
    import psycopg2  # import tardio: os testes unitários não precisam do driver

    return psycopg2.connect(url)


def _applied(cur) -> set[str]:
    cur.execute("SELECT to_regclass(%s)", (LEDGER,))
    if cur.fetchone()[0] is None:
        sys.exit(f"{LEDGER} não existe neste banco; crie o ledger antes de aplicar")
    cur.execute(f"SELECT name FROM {LEDGER}")
    return {row[0] for row in cur.fetchall()}


def cmd_status(conn) -> int:
    with conn.cursor() as cur:
        applied = _applied(cur)
    files = migration_files()
    todo = pending(files, applied)
    unknown = sorted(applied - set(files))
    print(f"aplicadas: {len(applied)}  arquivos: {len(files)}  pendentes: {len(todo)}")
    for name in todo:
        print(f"  PENDENTE  {name}")
    for name in unknown:
        print(f"  NO BANCO, SEM ARQUIVO  {name}")
    return 0


def _say(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


class _XidDivergente(RuntimeError):
    """O xid no fim não é o do recibo: o destino da transação original é incerto."""


def _apply_guarded(conn, name: str, sql: str) -> int:
    """Uma transação: limites curtos, recibo pid/xid, locks NOWAIT, DDL, ledger.

    Sem retry. Falha antes do COMMIT: rollback; se o rollback não confirmar, não
    se presume aborto. Falha no COMMIT: resultado incerto, sem rollback.
    """
    if conn.autocommit:
        sys.exit(f"{name}: autocommit ligado; recusado")
    xid = None
    try:
        with conn.cursor() as cur:
            for key, value in GUARDED_SETTINGS:
                cur.execute(f"SET LOCAL {key} = '{value}'")
            cur.execute(
                "SELECT " + ", ".join("current_setting(%s)" for _ in GUARDED_SETTINGS),
                tuple(key for key, _ in GUARDED_SETTINGS),
            )
            if tuple(cur.fetchone()) != tuple(value for _, value in GUARDED_SETTINGS):
                raise RuntimeError("limites da transação não conferem")
            cur.execute("SELECT pg_backend_pid(), pg_current_xact_id()::text")
            pid, xid = cur.fetchone()
            if not (
                type(pid) is int
                and pid > 0
                and isinstance(xid, str)
                and re.fullmatch(r"[1-9][0-9]*", xid)
            ):
                xid = None
                raise RuntimeError("pid/xid inválidos")
            _say(f"recibo: migration={name} pid={pid} xid={xid}")
            for table in GUARDED_LOCKS:
                cur.execute(f"LOCK TABLE {table} IN SHARE ROW EXCLUSIVE MODE NOWAIT")
            cur.execute(sql)
            cur.execute(f"INSERT INTO {LEDGER} (name) VALUES (%s)", (name,))
            cur.execute("SELECT pg_current_xact_id()::text")
            xid_final = cur.fetchone()[0]
            if xid_final != xid:
                raise _XidDivergente(f"xid original={xid} xid final={xid_final}")
    except BaseException as exc:
        why = f"{type(exc).__name__} {getattr(exc, 'pgcode', None) or ''}".strip()
        if isinstance(exc, _XidDivergente):
            try:
                conn.rollback()
                rb_txt = "confirmado"
            except BaseException as rb:
                rb_txt = f"NÃO confirmado ({type(rb).__name__})"
            _say(
                f"RESULTADO INCERTO: {name} xid original={xid} ({exc}); rollback da "
                f"transação atual {rb_txt}: não presuma aborto nem aplicação, "
                "não reexecute; exige verificação humana"
            )
            raise exc
        try:
            conn.rollback()
        except BaseException as rb:
            _say(
                f"FALHA antes do COMMIT ({why}); rollback NÃO confirmado "
                f"({type(rb).__name__}): não presuma aborto, não reexecute; xid={xid}"
            )
            raise exc
        _say(f"não aplicada: {name} ({why}); rollback confirmado; sem retry")
        raise
    try:
        conn.commit()
    except BaseException as exc:
        _say(
            f"COMMIT INCERTO: {name} ({type(exc).__name__}) xid={xid}: não presuma "
            "aborto, não reexecute; exige verificação humana"
        )
        raise
    print(f"aplicada: {name}")
    return 0


def cmd_apply(conn, name: str, *, transactional: bool) -> int:
    if name == GUARDED_MIGRATION and not transactional:
        sys.exit(f"{name}: --no-transaction é proibido para esta migration")
    path = MIGRATIONS_DIR / name
    if path.name != name or not path.is_file() or path.suffix != ".sql":
        sys.exit(f"arquivo inválido: {name}")
    if is_paused(path):
        sys.exit(f"{name} pertence a uma frente pausada ({PAUSED_MARKER})")
    try:
        sql = strip_outer_transaction(path.read_text(encoding="utf-8"))
    except ValueError as exc:
        sys.exit(f"{name}: {exc}")
    with conn.cursor() as cur:
        if name in _applied(cur):
            sys.exit(f"{name} já está registrada em {LEDGER}")
    conn.commit()
    if name == GUARDED_MIGRATION:
        return _apply_guarded(conn, name, sql)
    if not transactional:
        conn.autocommit = True
    try:
        with conn.cursor() as cur:
            cur.execute(sql)
            cur.execute(f"INSERT INTO {LEDGER} (name) VALUES (%s)", (name,))
        if transactional:
            conn.commit()
    except Exception:
        if transactional:
            conn.rollback()
        raise
    print(f"aplicada: {name}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status", help="lista migrations pendentes")
    ap = sub.add_parser("apply", help="aplica UMA migration")
    ap.add_argument("name", help="nome do arquivo em backend/migrations")
    ap.add_argument("--yes", action="store_true", help="confirma a escrita")
    ap.add_argument(
        "--no-transaction",
        action="store_true",
        help="só para CREATE INDEX CONCURRENTLY",
    )
    args = parser.parse_args(argv)
    if args.cmd == "apply" and not args.yes:
        parser.error("apply exige --yes")
    if args.cmd == "apply" and args.no_transaction and args.name == GUARDED_MIGRATION:
        parser.error(f"{args.name}: --no-transaction é proibido para esta migration")
    conn = _connect()
    try:
        if args.cmd == "status":
            return cmd_status(conn)
        return cmd_apply(conn, args.name, transactional=not args.no_transaction)
    finally:
        conn.close()


if __name__ == "__main__":
    raise SystemExit(main())
