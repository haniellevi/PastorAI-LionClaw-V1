"""Ordinary offline U1 contracts; SQL semantics require separate PG17 proof."""
from contextlib import nullcontext
from datetime import date
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy.exc import DBAPIError

from app.routers import conhecimento as api
from app.services import conhecimento as service
from app.services import conhecimento_editorial as editorial


@pytest.mark.parametrize("role", ["admin", "pastor", "membro", "operador", "lider_g12",
                                 "lider_consol", "lider_mult", "lider_celula"])
def test_editor_role_and_unique_link(monkeypatch, role):
    t, uid, person = uuid4(), uuid4(), uuid4()

    def rows(db, sql, **params):
        assert params["t"] == t
        if "responsabilidades_setor" in sql:
            return [{"pessoa_id": person}]
        assert params["p"] == person
        return [{"id": uid, "status": "ativo"}]

    monkeypatch.setattr(service, "rows", rows)
    db = type("DB", (), {"begin_nested": lambda self: nullcontext()})()
    assert service.editor_autorizado(db, t, uid, {role}) == (role in {"admin", "pastor"})


@pytest.mark.parametrize("case", ["absent", "duplicate", "unlinked", "wrong_user", "inactive", "ambiguous", "unknown_schema"])
def test_pastor_denied_without_proof(monkeypatch, case):
    t, uid, person = uuid4(), uuid4(), uuid4()

    def rows(db, sql, **params):
        if "responsabilidades_setor" in sql:
            if case == "unknown_schema":
                error = type("MissingColumn", (Exception,), {"sqlstate": "42703"})()
                raise DBAPIError(None, None, error)
            return [{"pessoa_id": person}] * {"absent": 0, "duplicate": 2}.get(case, 1)
        return {
            "unlinked": [],
            "wrong_user": [{"id": uuid4(), "status": "ativo"}],
            "inactive": [{"id": uid, "status": "inativo"}],
            "ambiguous": [{"id": uid, "status": "ativo"}] * 2,
        }[case]

    monkeypatch.setattr(service, "rows", rows)
    db = type("DB", (), {"begin_nested": lambda self: nullcontext()})()
    assert not service.editor_autorizado(db, t, uid, {"pastor"})


ROUTES = {
    ("GET", "/conhecimento/busca"),
    ("GET", "/conhecimento/documentos"),
    ("GET", "/conhecimento/versoes/{vid}"),
    ("POST", "/conhecimento/documentos"),
    *(("POST", "/conhecimento/documentos/{did}/" + name) for name in
      ("rascunhos", "enviar-revisao", "revisar", "publicar", "revogar")),
}


def test_routes_exact_u1():
    assert {(next(iter(r.methods)), r.path) for r in api.router.routes} == ROUTES


def test_create_app_serves_every_route_once():
    from app.main import create_app

    served = [(method, route.path) for route in create_app().routes
              for method in getattr(route, "methods", None) or ()
              if route.path.startswith("/conhecimento")]
    assert len(served) == len(ROUTES) and set(served) == ROUTES


def test_publication_conflict_before_write():
    uid, t, did, vid = (uuid4() for _ in range(4))
    payload = api.PublicarInput(operacao_id=uuid4(), versao_id=vid,
                                publicos=["papel:admin"], vigente_esperada_id=None)
    with pytest.raises(HTTPException) as error:
        editorial.apply_action(None, t, uid, {"admin"}, "publicar",
            {"id": did, "rascunho_id": vid, "vigente_id": uuid4()},
            {"id": vid, "estado": "em_revisao", "publicos": ["papel:admin"]}, payload)
    assert error.value.status_code == 409


def test_operation_replay_and_conflict(monkeypatch):
    from hashlib import sha256
    import json
    from unittest.mock import Mock

    t, uid, did, vid, op = (uuid4() for _ in range(5))
    payload = api.AcaoInput(operacao_id=op, versao_id=vid)
    fingerprint = sha256(json.dumps(
        dict(acao="revogar", documento_id=str(did), payload=payload.model_dump(mode="json")),
        sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    record = dict(id=op, documento_id=did, versao_id=vid, tipo="revogar",
                  ator_id=uid, fingerprint=fingerprint)
    monkeypatch.setattr(editorial, "actor", lambda db, user: (t, uid, {"admin"}))
    monkeypatch.setattr(editorial, "rows", lambda db, sql, **params: [record])
    db = Mock()
    assert editorial.executar(db, None, "revogar", did, payload) == dict(
        operacao_id=op, documento_id=did, versao_id=vid, acao="revogar")
    db.begin_nested.assert_not_called()
    with pytest.raises(HTTPException) as error:
        editorial.executar(db, None, "revogar", did,
                           api.AcaoInput(operacao_id=op, versao_id=uuid4()))
    assert error.value.status_code == 409


def test_admin_panel_lists_without_text_and_without_delete(monkeypatch):
    from datetime import datetime, timezone
    t, uid, did, vid = (uuid4() for _ in range(4))
    now = datetime.now(timezone.utc)
    monkeypatch.setattr(editorial, "contexto_leitura", lambda db, user: dict(
        t=t, uid=uid, admin=True, revisor=True, audiences=["papel:admin"]))
    monkeypatch.setattr(editorial, "versoes_legiveis", lambda db, user, ids, context: {vid})

    def rows(db, sql, **params):
        if "numeradas" in sql:
            return [dict(id=vid, documento_id=did, autor_id=uid, vigente_id=vid,
                         rascunho_id=None, vigente_numero=1, numero=1, total=1, estado="publicada",
                         publicos=["papel:membro"], criada_em=now, publicada_em=now, revisada_em=now)]
        return [dict(id=did, titulo="Título fictício", assunto="Assunto fictício", total_versoes=1)]

    monkeypatch.setattr(editorial, "rows", rows)
    panel = editorial.painel(None, None)
    doc = panel["documentos"][0]
    assert panel["pode_criar"] and panel["responsavel_id"] == uid
    assert doc["pode_excluir"] is False
    assert doc["versoes"][0]["pode_ler"] is True
    assert "conteudo" not in doc["versoes"][0]
