from unittest.mock import Mock
from uuid import UUID, uuid4

import pytest
from app.db.models import Celula
from app.deps import CurrentUser
from app.routers import pedidos_lideranca as pedidos
from fastapi import HTTPException
from sqlalchemy.exc import SQLAlchemyError


@pytest.fixture
def cenario(monkeypatch):
    user = CurrentUser(str(uuid4()), "ficticio", str(uuid4()), "a@example.invalid", "Pessoa",
                       roles=frozenset({"pastor"}))
    pedido_id = uuid4()
    linha = {
        "autor_id": uuid4(), "pessoa_id": uuid4(), "celula_id": None, "lider_anterior_id": None,
        "nome": "Célula fictícia", "bairro": "Bairro fictício", "cobertura": "Equipe fictícia",
        "resultado_id": None, "motivo_recusa": None,
    }
    db = Mock()
    db.execute.return_value.mappings.return_value.first.return_value = linha
    auth = Mock(return_value=(pedidos.Capacidade(solicitar=True, aprovar=True), None))
    monkeypatch.setattr(pedidos, "_autorizar", auth)
    # A saída de quem era membro é provada com banco, em test_pedidos_lideranca_pg17.py.
    monkeypatch.setattr(pedidos, "retirar_quem_vai_liderar", Mock())
    return db, user, pedido_id, linha, auth


def test_abertura_e_decisao_na_mesma_transacao(cenario, monkeypatch):
    db, user, id_pedido, linha, auth = cenario
    lideranca = Mock()
    monkeypatch.setattr(pedidos, "set_cell_leadership", lideranca)
    saida = pedidos.aprovar_pedido(id_pedido, db, user)
    auth.assert_called_once_with(db, user, aprovar=True)
    cell = db.add.call_args.args[0]
    assert cell.endereco == linha["bairro"]
    assert cell.id == saida.celula_id
    assert lideranca.call_args.kwargs["new_leader_id"] == linha["pessoa_id"]
    assert db.method_calls[-1][0] == "commit"
    consulta, parametros = db.execute.call_args_list[0].args
    assert "igreja_id = :t and id = :id for update" in str(consulta)
    assert str(parametros["t"]) == user.igreja_id


@pytest.mark.parametrize("existente", [False, True])
def test_reencontro_retirado_bloqueia_antes_de_gravar(cenario, monkeypatch, existente):
    db, user, id_pedido, linha, _ = cenario
    if existente:
        linha["celula_id"] = uuid4()
        cell = Celula(id=linha["celula_id"], ativo=True)
        monkeypatch.setattr(pedidos, "_celula", Mock(return_value=cell))
    # Serviço real de liderança, com leitura fictícia da ficha após a trava.
    consulta = Mock()
    consulta.scalar_one_or_none.return_value = Mock(
        arquivada_em=None, sem_interesse=False, apto_lider=False,
    )
    db.execute.side_effect = [db.execute.return_value, consulta, consulta, consulta]
    with pytest.raises(HTTPException, match="Reencontro"):
        pedidos.aprovar_pedido(id_pedido, db, user)
    db.add.assert_not_called()
    db.commit.assert_not_called()
    db.rollback.assert_called_once()


def test_repeticao_e_revogacao(cenario, monkeypatch):
    db, user, id_pedido, linha, auth = cenario
    linha["resultado_id"] = uuid4()
    lideranca = Mock()
    monkeypatch.setattr(pedidos, "set_cell_leadership", lideranca)
    assert pedidos.aprovar_pedido(id_pedido, db, user).celula_id == linha["resultado_id"]
    auth.side_effect = HTTPException(403)
    with pytest.raises(HTTPException) as erro:
        pedidos.aprovar_pedido(id_pedido, db, user)
    assert erro.value.status_code == 403
    lideranca.assert_not_called()
    db.commit.assert_not_called()


def test_falha_depois_da_lideranca_aborta_e_nao_expoe_detalhes(cenario, monkeypatch):
    db, user, id_pedido, _, _ = cenario
    monkeypatch.setattr(pedidos, "set_cell_leadership", Mock())
    db.flush.side_effect = SQLAlchemyError("conteúdo privado")
    with pytest.raises(HTTPException) as erro:
        pedidos.aprovar_pedido(id_pedido, db, user)
    assert erro.value.status_code == 503
    assert "privado" not in erro.value.detail
    db.rollback.assert_called_once()
    db.commit.assert_not_called()


def test_troca_intermediaria_de_lider_preserva_celula(cenario, monkeypatch):
    db, user, id_pedido, linha, _ = cenario
    linha["celula_id"] = uuid4()
    monkeypatch.setattr(pedidos, "_celula", Mock(return_value=Celula(lider_id=uuid4())))
    with pytest.raises(HTTPException, match="liderança da célula mudou"):
        pedidos.aprovar_pedido(id_pedido, db, user)
    db.commit.assert_not_called()


def test_pedido_ausente_ou_de_outra_igreja_tem_mesma_resposta(cenario):
    db, user, id_pedido, _, _ = cenario
    db.execute.return_value.mappings.return_value.first.return_value = None
    with pytest.raises(HTTPException) as erro:
        pedidos.aprovar_pedido(id_pedido, db, user)
    assert erro.value.status_code == 404
    assert db.execute.call_count == 1
    db.commit.assert_not_called()


def test_tabela_ausente_falha_fechada(monkeypatch):
    db = Mock()
    user = CurrentUser(str(uuid4()), "ficticio", str(uuid4()), "a@example.invalid", "Pessoa",
                       roles=frozenset({"pastor"}))
    monkeypatch.setattr(pedidos, "get_settings", lambda: Mock(celulas_pedidos_lideranca_enabled=True))
    conta = Mock()
    conta.first.return_value = Mock(pessoa_id=None)
    db.execute.side_effect = [conta, SQLAlchemyError("detalhes da tabela")]
    with pytest.raises(HTTPException) as erro:
        pedidos.capacidade(db, user)
    assert erro.value.status_code == 503
    assert erro.value.detail == pedidos.INDISPONIVEL
    db.rollback.assert_called_once()


def test_bairro_obrigatorio_e_validacao_sem_eco():
    with pytest.raises(HTTPException, match="bairro"):
        pedidos.Pedido(id=uuid4(), pessoa_id=uuid4(), nome="Célula fictícia", cobertura="Equipe")
    with pytest.raises(HTTPException) as erro:
        pedidos.Pedido.model_validate({"igreja_id": "conteúdo privado"})
    assert "privado" not in erro.value.detail


def test_criacao_concorrente_reutiliza_pedido_com_mesmo_autor_e_conteudo(cenario):
    db, user, id_pedido, linha, _ = cenario

    pedido = pedidos.Pedido(id=id_pedido, **{
        campo: linha[campo] for campo in pedidos.Campos.model_fields
    })
    consulta_anterior = Mock()
    consulta_anterior.mappings.return_value.first.return_value = None
    ficha = Mock()
    ficha.scalar_one_or_none.return_value = pedido.pessoa_id
    conflito = Mock()
    conflito.scalar.return_value = None
    vencedora = Mock()
    vencedora.mappings.return_value.first.return_value = {**linha, "autor_id": UUID(user.app_user_id)}
    db.execute.side_effect = [consulta_anterior, ficha, conflito, vencedora]
    assert pedidos.solicitar(pedido, db, user).id == id_pedido
    db.commit.assert_not_called()
    vencedora.mappings.return_value.first.return_value["autor_id"] = uuid4()
    db.execute.side_effect = [consulta_anterior, ficha, conflito, vencedora]
    with pytest.raises(HTTPException) as erro:
        pedidos.solicitar(pedido, db, user)
    assert erro.value.status_code == 409


@pytest.mark.parametrize("vinculo", ["autor", "candidato"])
def test_autor_e_candidato_nao_aprovam_o_proprio_pedido(cenario, vinculo):
    db, user, id_pedido, linha, auth = cenario
    if vinculo == "autor":
        linha["autor_id"] = UUID(user.app_user_id)
    else:
        auth.return_value = (pedidos.Capacidade(solicitar=True, aprovar=True), linha["pessoa_id"])
    with pytest.raises(HTTPException, match="Outro integrante da Central") as erro:
        pedidos.aprovar_pedido(id_pedido, db, user)
    assert erro.value.status_code == 403
    db.add.assert_not_called()
    db.commit.assert_not_called()
