"""CAP20 U1 — cadeia do espelho do CI na base integrada (item 243; reuso no 244).

Na base integrada a cadeia ativa traz ``20261204_210000_consolidacao_convites``.
A pré-condição dessa migration exige ``consolidacoes_igreja_id_id_key``; a
cadeia do repositório não cria essa chave e ela NÃO é fabricada aqui (R-06).
No espelho do CI o resultado correto é a recusa 55000, atômica.

``aplicar_cadeia_espelho_ci`` aplica a cadeia pelo aplicador real e aceita UMA
única falha: a recusa 55000 com a mensagem exata da chave de consolidacoes,
sem ledger nem objeto novo. Todo o resto PROPAGA sem conversão: outro
SQLSTATE (por exemplo 55P03 do NOWAIT), 55000 de outra pré-condição, erro do
aplicador (SystemExit/AssertionError), falha de qualquer outra migration,
convites aplicada com sucesso ou recusa que deixou resto. O resultado é a
cobertura U1 aplicada e convites como pendência explícita e única.

Interface para o item 244 (E3/E4): importar ``aplicar_cadeia_espelho_ci``,
``RecusaConvites``, ``recusa_esperada_de_convites`` e as constantes. Este
módulo não tem testes coletados, não lê ambiente, não cria banco e não recebe
SQL de fora; quem chama entrega o engine e a URL libpq do banco descartável
que já criou (guard D5.1 do ``conftest_rls``).
"""
from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass

import psycopg2
from sqlalchemy import text
from sqlalchemy.engine import Engine

from scripts import migrate

U1 = "20261018_130000_conhecimento_oficial.sql"
CONVITES = "20261204_210000_consolidacao_convites.sql"
CHAVE_CONSOLIDACOES = "consolidacoes_igreja_id_id_key"
RECUSA_SQLSTATE = "55000"
# Texto exato do RAISE da migration de convites para a chave de consolidacoes.
RECUSA_MENSAGEM = (
    "CAP55b pre-condicao: consolidacoes_igreja_id_id_key UNIQUE (igreja_id, id) ausente"
)
PENDENCIA_ESPELHO_CI = (CONVITES,)


class EspelhoCiDivergente(AssertionError):
    """O espelho do CI não terminou no estado único esperado."""


@dataclass(frozen=True)
class EstadoConvites:
    """O que a recusa de convites não pode alterar."""

    ledger: tuple[str, ...]
    chave_consolidacoes: bool
    objetos_convites: tuple[bool, bool, bool]
    restricoes_consolidacoes: tuple[tuple[str, str], ...]


@dataclass(frozen=True)
class RecusaConvites:
    sqlstate: str
    mensagem: str
    ledger: tuple[str, ...]
    pendentes: tuple[str, ...]


_Q_ESTADO_LEDGER = "select name from public.schema_migrations order by name"
_Q_ESTADO_OBJETOS = (
    "select to_regclass('public.consolidacao_convites') is not null, "
    "to_regclass('public.consolidacao_atribuicoes') is not null, "
    "to_regprocedure('public.fn_consolidacao_convites_transicao()') is not null"
)
_Q_ESTADO_RESTRICOES = (
    "select conname, pg_get_constraintdef(oid) from pg_constraint "
    "where conrelid = to_regclass('public.consolidacoes') order by 1"
)
_Q_ESTADO_CHAVE = (
    "select exists(select 1 from pg_constraint where conrelid = to_regclass('public.consolidacoes') "
    "and conname = :k and contype = 'u' "
    "and pg_get_constraintdef(oid) = 'UNIQUE (igreja_id, id)')"
)


def ler_estado_convites(engine: Engine) -> EstadoConvites:
    with engine.connect() as conn:
        return EstadoConvites(
            ledger=tuple(conn.scalars(text(_Q_ESTADO_LEDGER))),
            chave_consolidacoes=bool(
                conn.scalar(text(_Q_ESTADO_CHAVE), {"k": CHAVE_CONSOLIDACOES})
            ),
            objetos_convites=tuple(bool(v) for v in conn.execute(text(_Q_ESTADO_OBJETOS)).one()),
            restricoes_consolidacoes=tuple(
                tuple(r) for r in conn.execute(text(_Q_ESTADO_RESTRICOES)).all()
            ),
        )


def recusa_esperada_de_convites(exc: BaseException) -> bool:
    """Só a recusa 55000 da chave de consolidacoes; nada mais."""
    return (
        isinstance(exc, psycopg2.Error)
        and getattr(exc, "pgcode", None) == RECUSA_SQLSTATE
        and RECUSA_MENSAGEM in str(exc)
    )


def _divergir(cond: object, motivo: str) -> None:
    if not cond:
        raise EspelhoCiDivergente(f"espelho do CI (CAP20 U1 + convites): {motivo}")


def aplicar_cadeia_espelho_ci(
    engine: Engine,
    libpq_url: str,
    *,
    aplicar: Callable[[str, str], None],
    ler_estado: Callable[[Engine], EstadoConvites] = ler_estado_convites,
    arquivos: Iterable[str] | None = None,
) -> RecusaConvites:
    """Aplica a cadeia ativa; convites precisa recusar com 55000 de forma atômica.

    ``aplicar(libpq_url, nome)`` é o aplicador real (``_apply`` do CAP07a, que
    chama ``scripts/migrate.py``). ``arquivos`` só existe para dublês; o padrão
    é ``migrate.migration_files()``.
    """
    files = list(migrate.migration_files() if arquivos is None else arquivos)
    _divergir(U1 in files, f"{U1} ausente da cadeia: a cobertura U1 sumiu")
    _divergir(CONVITES in files, f"{CONVITES} ausente: este espelho é o da base integrada")
    recusa: tuple[str, str, tuple[str, ...]] | None = None
    for name in files:
        if name != CONVITES:
            aplicar(libpq_url, name)
            continue
        antes = ler_estado(engine)
        _divergir(not antes.chave_consolidacoes,
                  f"{CHAVE_CONSOLIDACOES} presente antes de convites: não é o espelho do CI")
        _divergir(antes.objetos_convites == (False, False, False),
                  "objetos de convites já existem antes da migration")
        _divergir(CONVITES not in antes.ledger, f"{CONVITES} já está no ledger")
        try:
            aplicar(libpq_url, name)
        except psycopg2.Error as exc:
            if not recusa_esperada_de_convites(exc):
                raise
            depois = ler_estado(engine)
            if depois != antes:
                raise EspelhoCiDivergente(
                    "espelho do CI: recusa de convites não foi atômica "
                    f"(antes={antes!r} depois={depois!r})"
                ) from exc
            recusa = (exc.pgcode, RECUSA_MENSAGEM, antes.ledger)
        else:
            raise EspelhoCiDivergente(
                f"espelho do CI: {CONVITES} foi aplicada; sem a chave física ela "
                "precisa recusar com 55000"
            )
    _divergir(recusa is not None, "convites não foi tentada")
    final = ler_estado(engine)
    pendentes = tuple(migrate.pending(files, set(final.ledger)))
    _divergir(pendentes == PENDENCIA_ESPELHO_CI,
              f"pendências {list(pendentes)} diferem de {list(PENDENCIA_ESPELHO_CI)}")
    _divergir(U1 in final.ledger, f"{U1} não registrada no ledger")
    _divergir(not final.chave_consolidacoes, f"{CHAVE_CONSOLIDACOES} surgiu no espelho")
    _divergir(final.objetos_convites == (False, False, False), "objeto de convites surgiu")
    sqlstate, mensagem, ledger = recusa
    return RecusaConvites(sqlstate, mensagem, ledger, pendentes)
