from types import SimpleNamespace
from unittest.mock import Mock
from uuid import UUID

import pytest
from app.services.jornada import validar_caminho
from fastapi import HTTPException
from sqlalchemy.exc import DBAPIError

A, B, C = (UUID(int=i) for i in range(1, 4))


@pytest.mark.parametrize("vinculos", [{}, {B: C, C: A}, {B: C, C: B}])
def test_recusa_autolideranca_e_ciclos(vinculos):
    lider = B if vinculos else A
    with pytest.raises(HTTPException) as error:
        validar_caminho(vinculos, A, lider)
    assert error.value.status_code == 409


def test_aceita_cadeia_sem_ciclo():
    validar_caminho({B: C, C: None}, A, B)


@pytest.mark.parametrize("disponivel,apto,ciclo,esperado", [
    (False, True, False, 409),
    (True, False, False, 409),
    (True, True, True, 409),
    (True, True, False, None),
])
def test_revalida_antes_de_gravar(monkeypatch, disponivel, apto, ciclo, esperado):
    from app.services import jornada

    pessoa = SimpleNamespace(id=A, lider_id=None)
    lider = SimpleNamespace(id=B, apto_lider=apto)
    chamadas = []
    monkeypatch.setattr(jornada, "autorizar", lambda *_, **__: C)

    class Doble:
        def execute(self, query, params=None):
            chamadas.append(str(query))
            if len(chamadas) == 1:
                return SimpleNamespace(scalar_one=lambda: disponivel)
            if len(chamadas) == 2:
                return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: [pessoa, lider]))
            return SimpleNamespace(all=lambda: [(A, None), (B, A if ciclo else None)])

        def commit(self):
            chamadas.append("commit")

    if esperado:
        with pytest.raises(HTTPException) as error:
            jornada.definir_lider(Doble(), object(), A, B)
        assert error.value.status_code == esperado
        assert pessoa.lider_id is None
        assert "commit" not in chamadas
    else:
        jornada.definir_lider(Doble(), object(), A, B)
        assert pessoa.lider_id == B
        assert chamadas[-1] == "commit"
    assert "pg_try_advisory_xact_lock" in chamadas[0]
    if disponivel:
        assert "FOR UPDATE" in chamadas[1]
        assert "pessoas.igreja_id" in chamadas[1]
        assert "arquivada_em IS NULL" in chamadas[1]


def test_lider_de_celula_nao_pode_alterar_etapa_avancada():
    from app.routers.pipeline import PipelineUpdateRequest, update_pipeline

    user = SimpleNamespace(roles={"lider_g12"}, has_any_role=lambda _: True)
    with pytest.raises(HTTPException) as error:
        update_pipeline(PipelineUpdateRequest(pessoaId=str(A), etapa="discipular"), object(), user)
    assert error.value.status_code == 403


def test_caminho_sem_revalidacao_nao_promove_etapa_avancada():
    from app.domain.pipeline import validate_transition

    assert not validate_transition(
        current_tipo="membro", current_etapa="consolidar", target_etapa="enviar",
        target_subetapa=None, presencas_celula=0, aceitou_jesus=False,
    ).allowed


@pytest.mark.parametrize(
    ("escrita", "code", "esperado"),
    [(True, "55P03", HTTPException), (False, "55P03", DBAPIError),
     (True, "XX000", DBAPIError)],
)
def test_autorizacao_trata_somente_a_disputa_de_escrita(monkeypatch, escrita, code, esperado):
    from app.services import jornada

    error = DBAPIError(None, None, SimpleNamespace(pgcode=code))
    authorize = Mock(side_effect=error)
    monkeypatch.setattr(jornada, "central_ativa", authorize)
    db = Mock()
    user = SimpleNamespace(roles={"pastor"}, igreja_id=str(A), app_user_id=str(B))
    with pytest.raises(esperado) as rejected:
        jornada.autorizar(db, user, escrita=escrita)
    if esperado is HTTPException:
        assert rejected.value.status_code == 409
        db.rollback.assert_called_once_with()
    else:
        assert rejected.value is error
        db.rollback.assert_not_called()
