"""Contratos de leitura de Enviar, com dados fictícios e sem DDL."""

import sqlite3
from contextlib import closing
from types import SimpleNamespace
from uuid import UUID

from app.db.session import get_db
from app.deps import require_central
from app.routers.enviar import router
from fastapi import FastAPI
from fastapi.testclient import TestClient


class Session:
    papel = "pastor"

    def execute(self, statement, params):
        with closing(sqlite3.connect(":memory:")) as db:
            db.row_factory = sqlite3.Row
            cursor = db.execute(
                """with
                app_users(id, igreja_id, pessoa_id, nome, status) as
                    (values (:u, :t, null, 'Central fictícia', 'ativo')),
                user_roles(igreja_id, user_id, papel) as (values (:t, :u, :papel)),
                pessoas(id, igreja_id, nome, apto_lider, arquivada_em, sem_interesse) as
                    (values ('a', :t, 'Ana', true, null, false),
                            ('b', :t, 'Bia', true, null, false),
                            ('c', :t, 'Cris', true, 'data', false),
                            ('d', 'outra', 'Dani', true, null, false),
                            ('e', :t, 'Eli', true, null, true)),
                enviar_avaliacoes(id, igreja_id, pessoa_id, ordem, decisao, origem,
                                  criada_em, versao_regras) as
                    (values ('av-a', :t, 'a', 1, 'apto', 'legado', '2026-01-01', 'v0'),
                            ('av-b1', :t, 'b', 1, 'apto', 'legado', '2026-01-02', 'v0'),
                            ('av-b2', :t, 'b', 2, 'nao_apto', 'avaliacao', '2026-01-01', 'v0'),
                            ('av-x', 'outra', 'a', 3, 'nao_apto', 'avaliacao', '2026-01-03', 'v0')),
                celulas(id, igreja_id, nome) as (values ('cel', :t, 'Monte')),
                celula_solicitacao(id, igreja_id, celula_id, tipo, status, created_at, decidido_em) as
                    (values ('r1', :t, 'cel', 'multiplicacao', 'rejeitada', '2026-01-01', '2026-01-03'),
                            ('r2', 'outra', 'cel', 'multiplicacao', 'aprovada', '2026-01-01', null),
                            ('r3', :t, 'cel', 'alterar_dia', 'aprovada', '2026-01-01', null))
                """ + (str(statement).replace("with filtrado", ", filtrado", 1)
                       if str(statement).lstrip().startswith("with filtrado") else str(statement)),
                {"t": "igreja", "u": "ator", **{k: str(v) if isinstance(v, UUID) else v
                 for k, v in params.items()}, "papel": self.papel},
            )
            rows = [dict(row) for row in cursor]
        return SimpleNamespace(mappings=lambda: SimpleNamespace(
            first=lambda: next(iter(rows), None), all=lambda: rows,
        ))


def test_colecoes_filtram_vigencia_igreja_e_revalidam_central():
    app = FastAPI()
    app.include_router(router)
    db = Session()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[require_central] = lambda: SimpleNamespace(
        igreja_id=str(UUID(int=1)), app_user_id=str(UUID(int=2)),
    )
    with TestClient(app) as client:
        aptos = client.get("/enviar/pessoas?grupo=aptos")
        assert aptos.status_code == 200
        assert [row["nome"] for row in aptos.json()["items"]] == ["Ana"]
        pendentes = client.get("/enviar/pessoas?grupo=pendentes&q=Bia")
        assert [row["nome"] for row in pendentes.json()["items"]] == ["Bia"]
        assert not pendentes.json()["items"][0]["apto_lider"]
        assert client.get("/enviar/pessoas?grupo=aptos&page=2").json()["total"] == 1
        history = client.get("/enviar/historico?q=Monte").json()
        assert history["items"] == [{
            "id": "r1", "tipo": "multiplicacao", "status": "rejeitada",
            "criada_em": "2026-01-01", "decidido_em": "2026-01-03", "celula_id": "cel",
        }]
        db.papel = "lider_celula"
        for path in ("pessoas", "historico"):
            assert client.get(f"/enviar/{path}").status_code == 403
