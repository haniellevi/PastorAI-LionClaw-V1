from app.config import Settings


def test_conexao_exige_chave_propria_e_veto_geral():
    assert not Settings(_env_file=None, allow_real_sends=True).whatsapp_connection_enabled
    assert not Settings(_env_file=None, allow_whatsapp_connection=True).whatsapp_connection_enabled
    settings = Settings(_env_file=None, allow_real_sends=True, allow_whatsapp_connection=True)
    assert settings.whatsapp_connection_enabled




def test_conexao_fechada_nao_cria_instancia(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import Mock
    from uuid import UUID

    import pytest
    from app.routers import whatsapp
    from fastapi import HTTPException

    monkeypatch.setattr(whatsapp, "get_settings", lambda: Settings(
        _env_file=None, allow_real_sends=True, allow_whatsapp_connection=False,
    ))
    db = Mock()
    db.execute.return_value.scalar_one_or_none.return_value = None
    provider = Mock()
    with pytest.raises(HTTPException) as rejected:
        whatsapp.post_connection(
            whatsapp.ConnectRequest(action="connect"), db=db,
            current_user=SimpleNamespace(igreja_id=str(UUID(int=1))), evolution=provider,
        )
    assert rejected.value.status_code == 502
    assert provider.mock_calls == []
    db.add.assert_not_called()
    db.commit.assert_not_called()


def test_conexao_aberta_busca_igreja_da_sessao_e_preserva_falha(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import Mock
    from uuid import UUID

    import pytest
    from app.routers import whatsapp
    from app.services.evolution import EvolutionError
    from fastapi import HTTPException

    church = UUID(int=1)
    monkeypatch.setattr(whatsapp, "get_settings", lambda: Settings(
        _env_file=None, allow_real_sends=True, allow_whatsapp_connection=True,
    ))
    connection = SimpleNamespace(instance="instancia-ficticia", status="online")
    db = Mock()
    db.execute.return_value.scalar_one_or_none.return_value = connection
    provider = Mock()
    provider.disconnect.side_effect = EvolutionError("Falha fictícia")
    with pytest.raises(HTTPException) as rejected:
        whatsapp.post_connection(
            whatsapp.ConnectRequest(action="disconnect"), db=db,
            current_user=SimpleNamespace(igreja_id=str(church)), evolution=provider,
        )
    assert rejected.value.status_code == 502
    query = db.execute.call_args.args[0].compile()
    assert "whatsapp_connections.igreja_id" in str(query)
    assert church in query.params.values()
    provider.disconnect.assert_called_once_with("instancia-ficticia")
    assert connection.status == "online"
    db.commit.assert_not_called()
