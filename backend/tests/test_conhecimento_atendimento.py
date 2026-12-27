from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest

from app.services import conhecimento_atendimento as atendimento


@pytest.fixture
def caso(monkeypatch):
    chave = atendimento.ChaveEncaminhamento(*(uuid4() for _ in range(4)))
    conv = SimpleNamespace(
        estado="ia", assumido_por=None, assumido_em=None, espera_desde=None,
    )
    db = Mock()
    db.execute.return_value.scalar_one_or_none.return_value = conv
    portas = Mock()
    portas.autorizar.return_value = True
    portas.avisar_uma_vez.return_value = True
    portas.transferir_uma_vez.side_effect = lambda chave, aplicar: aplicar(db)
    destino = Mock(return_value=None)
    fence = Mock()
    monkeypatch.setattr(atendimento, "_responsavel", destino)
    monkeypatch.setattr(atendimento, "fence_agent_replies_for_handoff", fence)
    return chave, portas, db, conv, destino, fence


def test_chave_fechada(caso):
    chave, portas, *_ = caso
    assert atendimento.encaminhar(chave, portas) == "desabilitado"
    assert portas.mock_calls == []


@pytest.mark.parametrize("destinatario", [False, True])
def test_avisa_antes_e_encaminha(caso, destinatario):
    chave, portas, _, conv, destino, fence = caso
    uid = uuid4() if destinatario else None
    destino.return_value = uid
    portas.avisar_uma_vez.side_effect = lambda *args: conv.estado == "ia"
    assert atendimento.encaminhar(chave, portas, habilitado=True) == "encaminhado"
    assert [c[0] for c in portas.mock_calls] == [
        "avisar_uma_vez", "transferir_uma_vez", "autorizar",
    ]
    assert conv.estado == "humano"
    assert conv.assumido_por == uid
    assert (conv.espera_desde is None) == destinatario
    fence.assert_called_once()


def test_aviso_incerto_nao_transfere(caso):
    chave, portas, _, conv, _, fence = caso
    portas.avisar_uma_vez.return_value = None
    assert atendimento.encaminhar(chave, portas, habilitado=True) == "aviso_pendente"
    portas.transferir_uma_vez.assert_not_called()
    assert conv.estado == "ia"
    fence.assert_not_called()


@pytest.mark.parametrize("motivo", ["revogado", "outra_igreja", "titularidade"])
def test_revalida_antes_de_transferir(caso, motivo):
    chave, portas, db, conv, destino, fence = caso
    if motivo == "revogado":
        portas.autorizar.return_value = False
    elif motivo == "outra_igreja":
        db.execute.return_value.scalar_one_or_none.return_value = None
    else:
        conv.assumido_por = uuid4()
    assert atendimento.encaminhar(chave, portas, habilitado=True) == "bloqueado"
    assert conv.estado == "ia"
    destino.assert_not_called()
    fence.assert_not_called()


def test_falha_e_repeticao_com_recibos_idempotentes(caso):
    chave, portas, db, _, _, fence = caso
    avisos = set()
    transferencias = {}
    tentativas = 0

    def avisar(chave, texto):
        avisos.add(chave)
        return True

    def transferir(chave, aplicar):
        nonlocal tentativas
        tentativas += 1
        if tentativas == 1:
            raise RuntimeError("falha fictícia antes do commit")
        if chave not in transferencias:
            transferencias[chave] = aplicar(db)
        return transferencias[chave]

    portas.avisar_uma_vez.side_effect = avisar
    portas.transferir_uma_vez.side_effect = transferir
    with pytest.raises(RuntimeError):
        atendimento.encaminhar(chave, portas, habilitado=True)
    for _ in range(2):
        assert atendimento.encaminhar(chave, portas, habilitado=True) == "encaminhado"
    assert avisos == {chave}
    assert len(transferencias) == 1
    fence.assert_called_once()


@pytest.mark.parametrize("papel", ["pastor", "membro", None])
def test_responsavel_exige_conta_elegivel_e_acesso_ao_inbox(monkeypatch, papel):
    igreja_id, uid = uuid4(), uuid4()

    def consultar(db, sql, **params):
        assert params["t"] == igreja_id
        for condicao in (
            "igreja_id=:t and setor='conhecimento_oficial'",
            "anulada_em is null",
            "inicio<=:em and (fim is null or fim>:em)",
            "p.igreja_id=:t and p.id=v.pessoa_id",
            "u.igreja_id=p.igreja_id and u.pessoa_id=p.id",
            "v.total=1 and p.arquivada_em is null",
            "u.status='ativo' and u.clerk_user_id is not null",
            "r.igreja_id=:t and r.user_id=u.id where u.total=1",
        ):
            assert condicao in sql
        return [{"id": uid, "papel": papel}] if papel else []

    monkeypatch.setattr(atendimento, "rows", consultar)
    assert atendimento._responsavel(Mock(), igreja_id) == (uid if papel == "pastor" else None)


def test_erro_no_aviso_nao_transfere(caso):
    chave, portas, _, conv, _, fence = caso
    portas.avisar_uma_vez.side_effect = RuntimeError("transporte incerto")
    with pytest.raises(RuntimeError, match="transporte incerto"):
        atendimento.encaminhar(chave, portas, habilitado=True)
    portas.transferir_uma_vez.assert_not_called()
    assert conv.estado == "ia"
    fence.assert_not_called()
