"""Provas PostgreSQL 17 da persistência CAP58c E3.

Opt-in via ``RLS_TEST_DATABASE_URL`` (guard D5.1 de ``conftest_rls``). Cada
laboratório cria um banco descartável, aplica a cadeia ativa como superusuário do
cluster e aplica SOMENTE a migration E3 pelo ``scripts/migrate.py`` autenticado
como um proprietário próprio, NOSUPERUSER. A cadeia é a do espelho do CI
(``tests.cap20_u1_cadeia``): convites recusa com 55000 e fica pendente; a E3
entra na posição do seu nome, depois dela:

* ``lab``: proprietário com BYPASSRLS, o perfil esperado do ``postgres`` do
  Supabase. A aplicação conecta com ele e baixa para ``authenticated``;
* ``lab_sem_bypassrls``: contraprova. O FORCE RLS tem de barrar o evento
  derivado e nada pode persistir.

Superusuário ignora RLS, por isso não serve de prova da identidade do gatilho.
Confirmar o perfil FÍSICO do proprietário em PROD continua no gate E1-PROD, fora
desta suíte. Nenhuma policy ou privilégio da migration é alterado. A única DDL
extra é um gatilho de falha injetada, criado e removido dentro do banco
descartável. Dados fictícios; nenhum provedor externo.

Hipóteses do laboratório (imitam o Supabase; não provam o perfil real):
BYPASSRLS do proprietário, ``grant authenticated`` ao proprietário, REFERENCES
e CREATE concedidos só para aplicar a E3 e os default privileges ``grant all``.
Fatos que a suíte prova sobre a migration em si: dono das tabelas e da função,
SECURITY DEFINER, FORCE RLS, policies, ACLs e o efeito de cada uma. O gatilho
derivador DEPENDE do BYPASSRLS do proprietário: ``enviar_eventos`` não tem
policy de INSERT. Isso é desenho da E3, não artefato do laboratório.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from contextlib import contextmanager

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError, StatementError
from sqlalchemy.orm import Session

from app.db.rls import set_tenant_context
from app.db.tenant_session import mark_tenant_scoped
from app.domain.enviar_detalhe import (
    AtorDetalhe,
    DecisaoRegistrada,
    PessoaDetalhe,
    montar_detalhe,
)
from app.services.tenant_deletion import TenantDeletionActor, delete_tenant_locally
from scripts import migrate
from tests.cap20_u1_cadeia import aplicar_cadeia_espelho_ci
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_cap07a_responsabilidades_pg17 import _PREAMBLE, _apply
from tests.test_cap58c_motivo_matriz import casos_de_motivo

pytestmark = pytest.mark.rls_integration

E3 = "20261208_115025_enviar_decisoes_pastorais.sql"
TABELAS = ("enviar_avaliacoes", "enviar_eventos")
FUNCOES = (
    "enviar_validar_retificacao",
    "enviar_preservar_registro",
    "enviar_registrar_evento",
)

_INSERIR = text(
    "insert into public.enviar_avaliacoes "
    "(id, igreja_id, pessoa_id, autor_id, decisao, origem, motivo, retifica_avaliacao_id) "
    "values (:id, :igreja, :pessoa, :autor, :decisao, :origem, :motivo, :retifica)"
)


# --------------------------------------------------------------------------
# Laboratório
# --------------------------------------------------------------------------
@contextmanager
def _laboratorio(rls_url: str, *, bypassrls: bool) -> Iterator[dict]:
    sufixo = uuid.uuid4().hex[:8]
    banco, dono, senha = f"cap58c_{sufixo}", f"cap58c_dono_{sufixo}", uuid.uuid4().hex
    cluster = create_engine(rls_url, isolation_level="AUTOCOMMIT", future=True)
    url_admin = make_url(rls_url).set(database=banco)
    url_dono = url_admin.set(username=dono, password=senha)
    admin = create_engine(url_admin, future=True)
    app = create_engine(url_dono, future=True)

    def libpq(url) -> str:
        return url.set(drivername="postgresql").render_as_string(hide_password=False)

    def aplicar(url: str, nome: str) -> None:
        """Só a E3 é aplicada pelo proprietário; o resto da cadeia, pelo superusuário."""
        if nome != E3:
            _apply(url, nome)
            return
        with admin.begin() as conn:
            conn.exec_driver_sql(
                f"create role {dono} login password '{senha}' nosuperuser "
                f"{'bypassrls' if bypassrls else 'nobypassrls'}"
            )
            conn.exec_driver_sql(f"grant authenticated to {dono}")
            conn.exec_driver_sql(f"grant usage, create on schema public to {dono}")
            conn.exec_driver_sql(
                f"grant references on public.igrejas, public.pessoas, public.app_users to {dono}"
            )
            conn.exec_driver_sql(f"grant select, insert on public.schema_migrations to {dono}")
            # Mesmos default privileges do histórico: os revokes da E3 têm o que revogar.
            for tipo in ("tables", "sequences", "functions"):
                conn.exec_driver_sql(
                    f"alter default privileges for role {dono} in schema public "
                    f"grant all on {tipo} to anon, authenticated, service_role"
                )
        _apply(libpq(url_dono), E3)

    try:
        with cluster.connect() as conn:
            conn.exec_driver_sql(f'create database "{banco}"')
        with admin.begin() as conn:
            conn.exec_driver_sql(_PREAMBLE)
        assert E3 in migrate.migration_files()
        aplicar_cadeia_espelho_ci(admin, libpq(url_admin), aplicar=aplicar)
        yield {"admin": admin, "app": app, "dono": dono}
    finally:
        app.dispose()
        admin.dispose()
        with cluster.connect() as conn:
            conn.exec_driver_sql(f'drop database if exists "{banco}" with (force)')
            conn.exec_driver_sql(f"drop role if exists {dono}")
        cluster.dispose()


@pytest.fixture(scope="module")
def lab(rls_database_url: str) -> Iterator[dict]:  # noqa: F811
    with _laboratorio(rls_database_url, bypassrls=True) as laboratorio:
        yield laboratorio


@pytest.fixture(scope="module")
def lab_sem_bypassrls(rls_database_url: str) -> Iterator[dict]:  # noqa: F811
    with _laboratorio(rls_database_url, bypassrls=False) as laboratorio:
        yield laboratorio


# --------------------------------------------------------------------------
# Ajudas
# --------------------------------------------------------------------------
def _pessoa(lab: dict, igreja: uuid.UUID) -> uuid.UUID:
    pessoa = uuid.uuid4()
    with lab["admin"].begin() as conn:
        conn.execute(
            text("insert into pessoas(id, igreja_id, nome, telefone) values (:id, :t, :n, :f)"),
            {"id": str(pessoa), "t": str(igreja), "n": "Pessoa Fictícia",
             "f": f"55{pessoa.int % 10**11:011d}"},
        )
    return pessoa


def _cadastro(lab: dict) -> dict:
    """Igreja, autor e pessoa próprios por teste: a história é imutável."""
    igreja, autor = uuid.uuid4(), uuid.uuid4()
    sub = f"clerk-cap58c-{autor.hex}"
    with lab["admin"].begin() as conn:
        conn.execute(
            text("insert into igrejas(id, nome) values (:id, :n)"),
            {"id": str(igreja), "n": f"Igreja Fictícia {igreja.hex[:8]}"},
        )
        conn.execute(
            text(
                "insert into app_users(id, igreja_id, clerk_user_id, nome, email, status) "
                "values (:id, :t, :c, 'Autor Fictício', :e, 'ativo')"
            ),
            {"id": str(autor), "t": str(igreja), "c": sub, "e": f"{autor.hex}@example.invalid"},
        )
    return {"igreja": igreja, "autor": autor, "sub": sub, "pessoa": _pessoa(lab, igreja)}


@contextmanager
def _tenant(lab: dict, igreja: uuid.UUID) -> Iterator[Session]:
    """Sessão como a do backend: login proprietário + seam de tenant real."""
    with Session(lab["app"], future=True) as db, db.begin():
        mark_tenant_scoped(db, igreja, source="teste-cap58c")
        yield db


@contextmanager
def _recusado(*codigos: str) -> Iterator[pytest.ExceptionInfo]:
    with pytest.raises(DBAPIError) as erro:
        yield erro
    assert erro.value.orig.pgcode in codigos, erro.value.orig


def _inserir(db, cadastro: dict, **alteracoes) -> uuid.UUID:
    dados = {
        "id": uuid.uuid4(), "igreja": cadastro["igreja"], "pessoa": cadastro["pessoa"],
        "autor": cadastro["autor"], "decisao": "nao_apto", "origem": "avaliacao",
        "motivo": "Registro fictício", "retifica": None,
    }
    dados.update(alteracoes)
    db.execute(
        _INSERIR,
        {k: str(v) if isinstance(v, uuid.UUID) else v for k, v in dados.items()},
    )
    return dados["id"]


def _contagem(lab: dict, pessoa: uuid.UUID) -> tuple[int, int]:
    """(decisões, eventos) lidos pelo superusuário, sem filtro de RLS."""
    with lab["admin"].connect() as conn:
        return tuple(
            conn.scalar(
                text(f"select count(*) from public.{tabela} where pessoa_id = :p"),
                {"p": str(pessoa)},
            )
            for tabela in TABELAS
        )


def _historico(db, pessoa: uuid.UUID) -> list[DecisaoRegistrada]:
    linhas = db.execute(
        text(
            "select id::text, ordem, decisao, origem, motivo, autor_id::text, criada_em, "
            "versao_regras, retifica_avaliacao_id::text "
            "from public.enviar_avaliacoes where pessoa_id = :p"
        ),
        {"p": str(pessoa)},
    ).all()
    return [
        DecisaoRegistrada(
            id=uuid.UUID(linha[0]), ordem=linha[1], decisao=linha[2], origem=linha[3],
            motivo=linha[4], autor_id=uuid.UUID(linha[5]), autor_nome=None,
            criada_em=linha[6], versao_regras=linha[7],
            retifica_avaliacao_id=uuid.UUID(linha[8]) if linha[8] else None,
        )
        for linha in linhas
    ]


def _detalhe(pessoa: uuid.UUID, decisoes: list[DecisaoRegistrada]) -> dict:
    return montar_detalhe(
        PessoaDetalhe(id=pessoa, nome="Pessoa Fictícia", arquivada=False,
                      csim=False, apto_lider=False),
        decisoes,
        AtorDetalhe(pessoa_id=None, autor_de_solicitacao=False),
    )


# --------------------------------------------------------------------------
# A1: identidade do gatilho derivador sob FORCE RLS
# --------------------------------------------------------------------------
def test_catalogo_identidade_force_rls_e_privilegios(lab):
    dono = lab["dono"]
    with lab["admin"].connect() as conn:
        assert conn.scalar(text("select current_setting('server_version_num')::int / 10000")) == 17
        assert conn.scalar(text("show server_encoding")) == "UTF8"
        assert tuple(conn.execute(text(
            "select prosecdef, proconfig, pg_get_userbyid(proowner) from pg_proc "
            "where oid = 'public.enviar_registrar_evento()'::regprocedure"
        )).one()) == (True, ["search_path=pg_catalog"], dono)
        atributos = text(
            "select rolsuper, rolbypassrls, rolcanlogin from pg_roles where rolname = :r"
        )
        assert tuple(conn.execute(atributos, {"r": dono}).one()) == (False, True, True)
        assert tuple(conn.execute(atributos, {"r": "authenticated"}).one()) == (False, False, False)
        for tabela in TABELAS:
            assert tuple(conn.execute(text(
                "select pg_get_userbyid(relowner), relrowsecurity, relforcerowsecurity "
                "from pg_class where oid = cast(:t as regclass)"
            ), {"t": f"public.{tabela}"}).one()) == (dono, True, True)
        # tgtype 5 = por linha (1) + INSERT (4), sem o bit BEFORE: é AFTER.
        assert tuple(conn.execute(text(
            "select tgenabled, tgtype, "
            "tgfoid = 'public.enviar_registrar_evento()'::regprocedure from pg_trigger "
            "where tgrelid = 'public.enviar_avaliacoes'::regclass "
            "and tgname = 'enviar_registrar_evento'"
        )).one()) == ("O", 5, True)
        assert [tuple(p) for p in conn.execute(text(
            "select tablename, policyname, roles::text, cmd from pg_policies "
            "where schemaname = 'public' and tablename in "
            "('enviar_avaliacoes', 'enviar_eventos') order by tablename, policyname"
        )).all()] == [
            ("enviar_avaliacoes", "tenant_isolation", "{authenticated}", "ALL"),
            ("enviar_eventos", "tenant_isolation", "{authenticated}", "SELECT"),
        ]
        concedidos = {
            (papel, tabela, privilegio)
            for papel in ("anon", "authenticated", "service_role")
            for tabela in TABELAS
            for privilegio in ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE",
                               "REFERENCES", "TRIGGER")
            if conn.scalar(
                text("select has_table_privilege(:r, :t, :p)"),
                {"r": papel, "t": f"public.{tabela}", "p": privilegio},
            )
        }
        assert concedidos == {("authenticated", t, "SELECT") for t in TABELAS}
        assert dict(tuple(c) for c in conn.execute(text(
            "select table_name, string_agg(column_name, ',' order by column_name) "
            "from information_schema.column_privileges where grantee = 'authenticated' "
            "and privilege_type in ('INSERT', 'UPDATE') and table_name in "
            "('enviar_avaliacoes', 'enviar_eventos') group by 1"
        )).all()) == {
            "enviar_avaliacoes": "autor_id,decisao,id,igreja_id,motivo,origem,"
                                 "pessoa_id,retifica_avaliacao_id",
        }
        for papel in ("anon", "authenticated", "service_role"):
            for funcao in FUNCOES:
                assert conn.scalar(
                    text("select has_function_privilege(:r, :f, 'EXECUTE')"),
                    {"r": papel, "f": f"public.{funcao}()"},
                ) is False, (papel, funcao)


def test_insercao_autenticada_deriva_um_unico_evento(lab):
    c = _cadastro(lab)
    with _tenant(lab, c["igreja"]) as db:
        assert tuple(db.execute(text(
            "select session_user::text, current_user::text, "
            "current_setting('app.tenant_igreja_id')"
        )).one()) == (lab["dono"], "authenticated", str(c["igreja"]))
        avaliacao = _inserir(db, c)
        eventos = db.execute(
            text(
                "select igreja_id::text, pessoa_id::text, avaliacao_id::text "
                "from public.enviar_eventos where pessoa_id = :p"
            ),
            {"p": str(c["pessoa"])},
        ).all()
        assert [tuple(e) for e in eventos] == [
            (str(c["igreja"]), str(c["pessoa"]), str(avaliacao))
        ]
    assert _contagem(lab, c["pessoa"]) == (1, 1)


def test_aplicacao_nao_grava_evento_direto_nem_colunas_do_servidor(lab):
    c = _cadastro(lab)
    with _tenant(lab, c["igreja"]) as db:
        avaliacao = _inserir(db, c)
    ids = {"id": str(uuid.uuid4()), "igreja": str(c["igreja"]),
           "pessoa": str(c["pessoa"]), "autor": str(c["autor"])}
    with _recusado("42501"), _tenant(lab, c["igreja"]) as db:
        db.execute(
            text(
                "insert into public.enviar_eventos (igreja_id, pessoa_id, avaliacao_id) "
                "values (:igreja, :pessoa, :avaliacao)"
            ),
            {**ids, "avaliacao": str(avaliacao)},
        )
    for coluna, valor, codigos in (
        ("ordem", "1", ("428C9", "42501")),
        ("criada_em", "now()", ("42501",)),
        ("versao_regras", "'enviar-sem-criterios-v0'", ("42501",)),
    ):
        with _recusado(*codigos), _tenant(lab, c["igreja"]) as db:
            db.execute(
                text(
                    "insert into public.enviar_avaliacoes (id, igreja_id, pessoa_id, "
                    f"autor_id, decisao, origem, motivo, {coluna}) values "
                    f"(:id, :igreja, :pessoa, :autor, 'nao_apto', 'avaliacao', 'x', {valor})"
                ),
                ids,
            )
    assert _contagem(lab, c["pessoa"]) == (1, 1)


def test_proprietario_sem_bypassrls_falha_fechado_e_nada_persiste(lab_sem_bypassrls):
    lab = lab_sem_bypassrls
    c = _cadastro(lab)
    with lab["admin"].connect() as conn:
        assert tuple(conn.execute(
            text("select rolsuper, rolbypassrls from pg_roles where rolname = :r"),
            {"r": lab["dono"]},
        ).one()) == (False, False)
        assert conn.scalar(text(
            "select relforcerowsecurity from pg_class "
            "where oid = 'public.enviar_eventos'::regclass"
        )) is True
        # O dono tem a ACL de INSERT: o 42501 abaixo só pode vir da RLS, não de
        # falta de privilégio. Separa as duas causas sem depender do idioma.
        assert conn.scalar(text(
            "select has_table_privilege(:r, 'public.enviar_eventos', 'INSERT')"
        ), {"r": lab["dono"]}) is True
    with _recusado("42501") as erro, _tenant(lab, c["igreja"]) as db:
        _inserir(db, c)
    # A decisão passa na própria policy; quem barra é o evento derivado.
    assert "enviar_eventos" in str(erro.value.orig)
    assert _contagem(lab, c["pessoa"]) == (0, 0)


# --------------------------------------------------------------------------
# Isolamento
# --------------------------------------------------------------------------
def test_outra_igreja_nao_ve_nem_grava(lab):
    a, b = _cadastro(lab), _cadastro(lab)
    with _tenant(lab, a["igreja"]) as db:
        _inserir(db, a)
    with _tenant(lab, b["igreja"]) as db:
        for tabela in TABELAS:
            assert db.scalar(text(f"select count(*) from public.{tabela}")) == 0
    for codigo, alteracoes in (
        ("42501", {"igreja": a["igreja"], "pessoa": a["pessoa"], "autor": a["autor"]}),
        ("23503", {"pessoa": a["pessoa"]}),
        ("23503", {"autor": a["autor"]}),
    ):
        with _recusado(codigo), _tenant(lab, b["igreja"]) as db:
            _inserir(db, b, **alteracoes)
    assert _contagem(lab, a["pessoa"]) == (1, 1)
    assert _contagem(lab, b["pessoa"]) == (0, 0)


def test_so_o_claim_sem_guc_de_tenant_nao_le_nem_grava(lab):
    c = _cadastro(lab)
    with _tenant(lab, c["igreja"]) as db:
        _inserir(db, c)
    with Session(lab["app"], future=True) as db, db.begin():
        set_tenant_context(db, c["sub"])
        assert db.scalar(text("select public.current_igreja_id()::text")) == str(c["igreja"])
        for tabela in TABELAS:
            assert db.scalar(text(f"select count(*) from public.{tabela}")) == 0
    with _recusado("42501"), Session(lab["app"], future=True) as db, db.begin():
        set_tenant_context(db, c["sub"])
        _inserir(db, c)
    assert _contagem(lab, c["pessoa"]) == (1, 1)


def test_data_api_anon_e_service_role_nao_alcancam_o_historico(lab):
    c = _cadastro(lab)
    with _tenant(lab, c["igreja"]) as db:
        _inserir(db, c)

    @contextmanager
    def data_api():
        with lab["admin"].connect() as conn:
            transacao = conn.begin()
            try:
                conn.exec_driver_sql("set local session authorization authenticator")
                conn.execute(
                    text(
                        "select set_config('app.tenant_igreja_id', :t, true), "
                        "set_config('role', 'authenticated', true)"
                    ),
                    {"t": str(c["igreja"])},
                )
                yield conn
            finally:
                transacao.rollback()

    with data_api() as conn:
        for tabela in TABELAS:
            assert conn.scalar(text(f"select count(*) from public.{tabela}")) == 0
    with _recusado("42501"), data_api() as conn:
        _inserir(conn, c)
    for papel in ("anon", "service_role"):
        for tabela in TABELAS:
            with _recusado("42501"), lab["admin"].begin() as conn:
                conn.exec_driver_sql(f"set local role {papel}")
                conn.execute(text(f"select count(*) from public.{tabela}"))
    assert _contagem(lab, c["pessoa"]) == (1, 1)


# --------------------------------------------------------------------------
# Atomicidade, inclusive falha parcial
# --------------------------------------------------------------------------
def test_falha_injetada_no_evento_desfaz_a_decisao(lab):
    c = _cadastro(lab)
    with lab["admin"].begin() as conn:
        conn.exec_driver_sql(
            "create function public.cap58c_falha_injetada() returns trigger "
            "language plpgsql as $$ begin "
            "raise exception 'falha injetada' using errcode = '58000'; end $$"
        )
        conn.exec_driver_sql(
            "create trigger cap58c_falha_injetada before insert on public.enviar_eventos "
            f"for each row when (new.pessoa_id = '{c['pessoa']}') "
            "execute function public.cap58c_falha_injetada()"
        )
    try:
        with _recusado("58000"), _tenant(lab, c["igreja"]) as db:
            _inserir(db, c)
        assert _contagem(lab, c["pessoa"]) == (0, 0)
    finally:
        with lab["admin"].begin() as conn:
            conn.exec_driver_sql("drop trigger cap58c_falha_injetada on public.enviar_eventos")
            conn.exec_driver_sql("drop function public.cap58c_falha_injetada()")


def test_uma_linha_invalida_desfaz_o_comando_e_a_transacao(lab):
    c = _cadastro(lab)
    with _recusado("23514"), _tenant(lab, c["igreja"]) as db:
        db.execute(
            text(
                "insert into public.enviar_avaliacoes "
                "(id, igreja_id, pessoa_id, autor_id, decisao, origem, motivo) values "
                "(:um, :igreja, :pessoa, :autor, 'nao_apto', 'avaliacao', 'válido'), "
                "(:dois, :igreja, :pessoa, :autor, 'nao_apto', 'avaliacao', '')"
            ),
            {"um": str(uuid.uuid4()), "dois": str(uuid.uuid4()), "igreja": str(c["igreja"]),
             "pessoa": str(c["pessoa"]), "autor": str(c["autor"])},
        )
    assert _contagem(lab, c["pessoa"]) == (0, 0)
    with _recusado("23514"), _tenant(lab, c["igreja"]) as db:
        _inserir(db, c)
        _inserir(db, c, motivo="")
    assert _contagem(lab, c["pessoa"]) == (0, 0)


def test_rollback_do_chamador_nao_deixa_decisao_nem_evento(lab):
    c = _cadastro(lab)
    with pytest.raises(RuntimeError, match="desistência"):
        with _tenant(lab, c["igreja"]) as db:
            _inserir(db, c)
            assert db.scalar(text("select count(*) from public.enviar_eventos")) == 1
            raise RuntimeError("desistência do chamador")
    assert _contagem(lab, c["pessoa"]) == (0, 0)


def test_savepoint_desfeito_preserva_so_a_primeira_decisao(lab):
    c = _cadastro(lab)
    with _tenant(lab, c["igreja"]) as db:
        primeira = _inserir(db, c)
        with _recusado("23514"), db.begin_nested():
            _inserir(db, c, motivo="")
        eventos = db.execute(text("select avaliacao_id::text from public.enviar_eventos")).all()
        assert [e[0] for e in eventos] == [str(primeira)]
    assert _contagem(lab, c["pessoa"]) == (1, 1)


def test_repetir_a_mesma_decisao_nao_duplica_o_evento(lab):
    c = _cadastro(lab)
    with _tenant(lab, c["igreja"]) as db:
        avaliacao = _inserir(db, c)
    with _recusado("23505"), _tenant(lab, c["igreja"]) as db:
        _inserir(db, c, id=avaliacao)
    with _tenant(lab, c["igreja"]) as db:
        repetida = db.execute(
            text(
                "insert into public.enviar_avaliacoes "
                "(id, igreja_id, pessoa_id, autor_id, decisao, origem, motivo) values "
                "(:id, :igreja, :pessoa, :autor, 'nao_apto', 'avaliacao', 'repetição') "
                "on conflict (id) do nothing"
            ),
            {"id": str(avaliacao), "igreja": str(c["igreja"]),
             "pessoa": str(c["pessoa"]), "autor": str(c["autor"])},
        )
        assert repetida.rowcount == 0
    assert _contagem(lab, c["pessoa"]) == (1, 1)


# --------------------------------------------------------------------------
# Ciclo de vida
# --------------------------------------------------------------------------
def test_retificacao_preserva_historia_e_o_leitor_elege_a_ultima(lab):
    c = _cadastro(lab)
    with _tenant(lab, c["igreja"]) as db:
        primeira = _inserir(db, c)
    with _tenant(lab, c["igreja"]) as db:
        segunda = _inserir(db, c, decisao="apto", origem="legado", retifica=primeira)
    with _tenant(lab, c["igreja"]) as db:
        detalhe = _detalhe(c["pessoa"], _historico(db, c["pessoa"]))
        eventos = db.execute(
            text("select avaliacao_id::text from public.enviar_eventos order by ordem")
        ).all()
    assert [d["id"] for d in detalhe["decisoes"]] == [str(segunda), str(primeira)]
    assert detalhe["decisoes"][0]["retifica_avaliacao_id"] == str(primeira)
    assert detalhe["decisao_vigente"]["id"] == str(segunda)
    assert [e[0] for e in eventos] == [str(primeira), str(segunda)]


def test_retificacao_invalida_nao_grava_nada(lab):
    c, outra_igreja = _cadastro(lab), _cadastro(lab)
    outra_pessoa = {**c, "pessoa": _pessoa(lab, c["igreja"])}
    with _tenant(lab, c["igreja"]) as db:
        de_outra_pessoa = _inserir(db, outra_pessoa)
    with _tenant(lab, outra_igreja["igreja"]) as db:
        de_outra_igreja = _inserir(db, outra_igreja)
    propria = uuid.uuid4()
    for alteracoes in (
        {"retifica": uuid.uuid4()},
        {"id": propria, "retifica": propria},
        {"retifica": de_outra_pessoa},
        {"retifica": de_outra_igreja},
    ):
        with _recusado("23514"), _tenant(lab, c["igreja"]) as db:
            _inserir(db, c, **alteracoes)
    assert _contagem(lab, c["pessoa"]) == (0, 0)


def test_historico_e_imutavel_para_aplicacao_proprietario_e_superusuario(lab):
    c = _cadastro(lab)
    with _tenant(lab, c["igreja"]) as db:
        _inserir(db, c)
    parametros = {"p": str(c["pessoa"])}
    for tabela in TABELAS:
        for comando in (
            f"update public.{tabela} set pessoa_id = pessoa_id where pessoa_id = :p",
            f"delete from public.{tabela} where pessoa_id = :p",
        ):
            with _recusado("42501"), _tenant(lab, c["igreja"]) as db:
                db.execute(text(comando), parametros)
            # Conexão do backend sem tenant (BYPASSRLS) e superusuário: só o gatilho barra.
            for conexao in (lab["app"], lab["admin"]):
                with _recusado("55000"), conexao.begin() as conn:
                    conn.execute(text(comando), parametros)
    assert _contagem(lab, c["pessoa"]) == (1, 1)


def test_autor_de_uma_decisao_nao_pode_ser_apagado(lab):
    c = _cadastro(lab)
    with _tenant(lab, c["igreja"]) as db:
        _inserir(db, c)
    with _recusado("23503") as erro, lab["admin"].begin() as conn:
        conn.execute(text("delete from app_users where id = :id"), {"id": str(c["autor"])})
    assert "enviar_avaliacoes" in str(erro.value.orig)
    assert _contagem(lab, c["pessoa"]) == (1, 1)


def test_excluir_a_pessoa_leva_decisoes_retificacoes_e_eventos(lab):
    c = _cadastro(lab)
    mantida = {**c, "pessoa": _pessoa(lab, c["igreja"])}
    with _tenant(lab, c["igreja"]) as db:
        primeira = _inserir(db, c)
        _inserir(db, c, retifica=primeira)
        _inserir(db, mantida)
    with lab["admin"].begin() as conn:
        conn.execute(text("delete from pessoas where id = :id"), {"id": str(c["pessoa"])})
    assert _contagem(lab, c["pessoa"]) == (0, 0)
    assert _contagem(lab, mantida["pessoa"]) == (1, 1)


def test_exclusao_da_igreja_pelo_servico_real_com_autor_da_plataforma(lab):
    c = _cadastro(lab)
    with _tenant(lab, c["igreja"]) as db:
        primeira = _inserir(db, c)
        _inserir(db, c, retifica=primeira)
    with lab["admin"].begin() as conn:
        conn.execute(
            text(
                "insert into platform_admins(id, app_user_id, email) "
                "values (:id, :u, 'plataforma@example.invalid')"
            ),
            {"id": str(uuid.uuid4()), "u": str(c["autor"])},
        )
    with Session(lab["admin"], future=True) as db:
        resultado = delete_tenant_locally(
            db, c["igreja"], TenantDeletionActor(None, "teste@example.invalid")
        )
        db.commit()
    assert resultado.deleted_now
    assert _contagem(lab, c["pessoa"]) == (0, 0)
    with lab["admin"].connect() as conn:
        assert conn.execute(
            text("select igreja_id from app_users where id = :id"), {"id": str(c["autor"])}
        ).one()[0] is None


# --------------------------------------------------------------------------
# Equivalência do motivo: PG17 UTF8 x Python
# --------------------------------------------------------------------------
def test_motivo_no_pg17_utf8_coincide_com_o_leitor_python(lab):
    c = _cadastro(lab)
    aceitos: dict[str, str] = {}
    divergencias: list[str] = []
    with _tenant(lab, c["igreja"]) as db:
        assert db.scalar(text("show server_encoding")) == "UTF8"
        assert db.scalar(text("show client_encoding")) == "UTF8"
        for rotulo, motivo, esperado in casos_de_motivo():
            try:
                with db.begin_nested():
                    avaliacao = _inserir(db, c, motivo=motivo)
            except DBAPIError as erro:
                assert erro.orig.pgcode == "23514", (rotulo, erro.orig)
                if esperado:
                    divergencias.append(f"PG17 recusou: {rotulo}")
            else:
                aceitos[str(avaliacao)] = motivo
                if not esperado:
                    divergencias.append(f"PG17 aceitou: {rotulo}")
        gravados = _historico(db, c["pessoa"])
    assert not divergencias
    # Ida e volta: o que o PG17 guardou é idêntico e passa no leitor Python.
    assert {str(d.id): d.motivo for d in gravados} == aceitos
    assert len(_detalhe(c["pessoa"], gravados)["decisoes"]) == len(aceitos)
    assert _contagem(lab, c["pessoa"]) == (len(aceitos), len(aceitos))


# --------------------------------------------------------------------------
# Defensivos: sequências de ordem, NUL e escrita parcial
# --------------------------------------------------------------------------
def test_sequencias_de_ordem_sem_privilegio_para_papeis_da_aplicacao(lab):
    """Só catálogo; nenhum nextval/setval é executado.

    Com os default privileges do Supabase, as sequências das colunas identity
    nascem com ``grant all`` para anon, authenticated e service_role; a E3
    revoga as duas pelo nome. Quem tiver UPDATE na sequência pode chamar
    ``setval`` e reordenar ou travar a história.

    Mede as duas sequências antes de afirmar, para que a falha de uma não
    esconda a outra. O nome real (``pg_get_serial_sequence``) tem de ser o
    nome revogado pela migration.
    """
    dono = lab["dono"]
    problemas: dict[str, list] = {}
    with lab["admin"].connect() as conn:
        for tabela in TABELAS:
            achados: list = []
            esperada = f"public.{tabela}_ordem_seq"
            sequencia = conn.scalar(
                text("select pg_get_serial_sequence(:t, 'ordem')"),
                {"t": f"public.{tabela}"},
            )
            if sequencia != esperada:
                achados.append(("nome", sequencia, esperada))
            if sequencia is None:
                problemas[tabela] = achados
                continue
            identidade = conn.execute(text(
                "select c.relkind, pg_get_userbyid(c.relowner), d.deptype "
                "from pg_class c join pg_depend d on d.classid = 'pg_class'::regclass "
                "and d.objid = c.oid and d.refobjid = cast(:t as regclass) "
                "where c.oid = cast(:s as regclass)"
            ), {"t": f"public.{tabela}", "s": sequencia}).all()
            if [tuple(linha) for linha in identidade] != [("S", dono, "i")]:
                achados.append(("identidade", [tuple(linha) for linha in identidade]))
            extras = sorted(
                tuple(linha)
                for linha in conn.execute(text(
                    "select coalesce(pg_get_userbyid(nullif(a.grantee, 0)), 'PUBLIC'), "
                    "a.privilege_type from pg_class c, "
                    "aclexplode(coalesce(c.relacl, acldefault('S', c.relowner))) a "
                    "where c.oid = cast(:s as regclass) and a.grantee <> c.relowner"
                ), {"s": sequencia}).all()
            )
            if extras:
                achados.append(("acl", extras))
            efetivos = [
                (papel, privilegio)
                for papel in ("anon", "authenticated", "service_role", "authenticator")
                for privilegio in ("USAGE", "SELECT", "UPDATE")
                if conn.scalar(
                    text("select has_sequence_privilege(:r, :s, :p)"),
                    {"r": papel, "s": sequencia, "p": privilegio},
                )
            ]
            if efetivos:
                achados.append(("efetivo", efetivos))
            if achados:
                problemas[tabela] = achados
    assert problemas == {}, problemas


def test_nul_nao_chega_ao_check_e_nada_persiste(lab):
    """Limite registrado para E5: o PG não guarda U+0000 em ``text``.

    O psycopg2 recusa no cliente, antes do CHECK. O leitor Python aceitaria o
    valor, então quem tem de recusar com erro de negócio é o caller E5.
    """
    c = _cadastro(lab)
    for motivo in ("\x00", "a\x00b", "a\x00"):
        with pytest.raises((ValueError, StatementError), match="NUL"):
            with _tenant(lab, c["igreja"]) as db:
                _inserir(db, c, motivo=motivo)
    assert _contagem(lab, c["pessoa"]) == (0, 0)


def _sem_escrita_parcial(lab: dict) -> None:
    """Invariante global, lido sem RLS: cada decisão tem exatamente um evento
    da mesma igreja e pessoa, e nenhum evento fica sem decisão."""
    with lab["admin"].connect() as conn:
        assert conn.scalar(text(
            "select count(*) from public.enviar_avaliacoes a "
            "where (select count(*) from public.enviar_eventos e "
            "where e.avaliacao_id = a.id and e.igreja_id = a.igreja_id "
            "and e.pessoa_id = a.pessoa_id) <> 1"
        )) == 0
        assert conn.scalar(text(
            "select count(*) from public.enviar_eventos e where not exists "
            "(select 1 from public.enviar_avaliacoes a where a.id = e.avaliacao_id)"
        )) == 0


# Por último no arquivo: cobre o que os testes anteriores deixaram no banco.
def test_nenhuma_escrita_parcial_no_laboratorio_com_bypassrls(lab):
    _sem_escrita_parcial(lab)


def test_nenhuma_escrita_parcial_no_laboratorio_sem_bypassrls(lab_sem_bypassrls):
    _sem_escrita_parcial(lab_sem_bypassrls)
