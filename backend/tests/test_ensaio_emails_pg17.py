"""Ensaio dos e-mails de acesso no modo lista curta, em PostgreSQL 17 e pelo app inteiro.

Convite da equipe, administrador do console, reenvio e nova senha: do pedido na tela ao
link aberto por quem recebeu. O cliente do Brevo, a lista curta (``canary``) e os links
assinados são os de verdade. Só a rede é de mentira, e responde como a documentação dos
dois provedores (Brevo e Clerk). Dados fictícios, com o DDD 20, que não existe.
"""
from __future__ import annotations

import json
import re
import uuid
from collections.abc import Callable
from functools import partial
from types import SimpleNamespace

import httpx
import jwt
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db.tenant_session import mark_cross_tenant
from app.services import clerk as clerk_service
from app.services.clerk import ClerkClient, get_clerk_client
from app.services.invite_identity import get_invite_identity_db
from app.services.rate_limit import get_rate_limiter
from tests.conftest_rls import rls_database_url  # noqa: F401
from tests.test_salvar_ao_mesmo_tempo_pg17 import (  # noqa: F401 - fixtures reutilizadas
    _administrador,
    _conta,
    _executar,
    _igreja,
    _pessoa,
    engine,
    http,
    template,
)

pytestmark = pytest.mark.rls_integration

PAINEL = "https://painel.example.invalid"
NA_LISTA, FORA = "na-lista@example.invalid", "fora-da-lista@example.invalid"
CONVITE_INVALIDO = (400, {"detail": "Convite inválido ou expirado. Peça um novo."})
CONVITE_USADO = (409, {"detail": "Este convite já foi ativado. Faça login normalmente."})
LINK_INVALIDO = (400, {"detail": "Link inválido ou expirado. Peça um novo."})
SENHA = "senha-ficticia"


class _Rede:
    """O Brevo e o Clerk do outro lado da rede; guarda cada e-mail pedido ao Brevo."""

    def __init__(self) -> None:
        self.emails: list[dict] = []
        self.acessos: dict[str, dict] = {}  # e-mail -> id e senha no Clerk
        self.ordem: list[str] = []  # quem o servidor procurou, na ordem

    def __call__(self, pedido: httpx.Request) -> httpx.Response:
        corpo = json.loads(pedido.content or b"{}")
        self.ordem.append(pedido.url.host.split(".")[1])
        if pedido.url.host == "api.brevo.com":
            assert (pedido.method, pedido.url.path) == ("POST", "/v3/smtp/email")
            self.emails.append(corpo)
            if any(len(quem.get("name", "")) > 70 for quem in corpo["to"]):
                return httpx.Response(400, json={"code": "invalid_parameter"})
            return httpx.Response(201, json={"messageId": f"<{len(self.emails)}@example.invalid>"})

        assert pedido.url.host == "api.clerk.com"
        partes = pedido.url.path.split("/")[3:]  # /v1/users/{id}/{ação}
        if not partes and pedido.method == "GET":
            achado = self.acessos.get(pedido.url.params["email_address"])
            return httpx.Response(200, json=[{"id": achado["id"]}] if achado else [])
        if not partes:
            novo = {"id": f"user_{uuid.uuid4().hex}", "senha": corpo["password"]}
            self.acessos[corpo["email_address"][0]] = novo
            return httpx.Response(200, json={"id": novo["id"]})
        [acesso] = [um for um in self.acessos.values() if um["id"] == partes[0]]
        if pedido.method == "PATCH":
            acesso["senha"] = corpo["password"]
            return httpx.Response(200, json={"id": acesso["id"]})
        certa = corpo["password"] == acesso["senha"]
        return httpx.Response(200 if certa else 422, json={"verified": certa})


@pytest.fixture()
def rede(engine, http, monkeypatch) -> _Rede:  # noqa: F811
    for nome, valor in {
        "brevo_send_mode": "canary", "brevo_canary_recipients": NA_LISTA,
        "brevo_api_key": "chave-ficticia", "clerk_secret_key": "segredo-ficticio",
        "session_jwt_secret": "segredo-ficticio-dos-links-assinados", "frontend_url": PAINEL,
    }.items():
        monkeypatch.setattr(get_settings(), nome, valor)
    rede = _Rede()
    monkeypatch.setattr(httpx, "Client", partial(httpx.Client, transport=httpx.MockTransport(rede)))
    clerk = ClerkClient()

    def identidade():
        with Session(engine) as db:
            mark_cross_tenant(db, source="invite_identity_guard")
            yield db

    http.app.dependency_overrides.update({
        get_clerk_client: lambda: clerk,
        get_invite_identity_db: identidade,
        get_rate_limiter: lambda: SimpleNamespace(enforce_ip=lambda *_: None,
                                                  enforce_account=lambda *_: None),
    })
    return rede


def _sessao(conta) -> dict:
    """A sessão assinada que o painel usa depois de entrar."""
    return {"Authorization": f"Bearer {ClerkClient()._mint_session_token(f'clerk-{conta['id']}')}"}


def _resposta(resposta) -> tuple:
    return resposta.status_code, resposta.json()


def _links(rede: _Rede, caminho: str) -> list[str]:
    """O token de cada link que chegou; o botão, o endereço e o texto levam ao mesmo lugar."""
    tokens = []
    for email in rede.emails:
        [link] = re.findall(rf"{re.escape(PAINEL)}/\S+", email["textContent"])
        assert email["htmlContent"].count(f'href="{link}"') == 2
        assert link.startswith(f"{PAINEL}/{caminho}/")
        tokens.append(link.rsplit("/", 1)[1])
    return tokens


def _minutos(token: str) -> float:
    dados = jwt.decode(token, options={"verify_signature": False})
    return (dados["exp"] - dados["iat"]) / 60


# --------------------------------------------------------------------------
# Convite e reenvio
# --------------------------------------------------------------------------
def _pela_equipe(engine, http, email, nome) -> tuple:  # noqa: F811
    igreja = _igreja(engine)
    headers, pessoa = _sessao(_administrador(engine, igreja)), _pessoa(engine, igreja)
    _executar(engine, "update pessoas set nome = :n where id = :p", n=nome, p=pessoa)
    convite = http.post("/team/invite", json={"pessoaId": str(pessoa), "email": email}, headers=headers)
    conta = convite.json()["usuarioId"]

    def esperado(saiu):
        return 200, {"usuarioId": conta, "status": "convidado", "emailEnviado": saiu}

    return convite, esperado, lambda: http.post(f"/team/{conta}/resend", headers=headers), esperado


def _console(engine, http) -> dict:  # noqa: F811
    dono = _administrador(engine, _igreja(engine))
    _executar(engine, "insert into platform_admins(id, app_user_id, email) "
              "values (:i, :u, 'plataforma@example.invalid')", i=uuid.uuid4(), u=dono["id"])
    return _sessao(dono)


def _reenvio_do_console(http, headers, igreja, conta) -> Callable:  # noqa: F811
    return lambda: http.post(f"/admin/igrejas/{igreja}/admins/{conta}/reenviar", headers=headers)


def _igreja_nova(engine, http, email, nome) -> tuple:  # noqa: F811
    headers = _console(engine, http)
    convite = http.post("/admin/igrejas", headers=headers, json={
        "nome": "Igreja Fictícia", "admin": {"nome": nome, "email": email}})
    igreja, conta = convite.json()["igrejaId"], convite.json()["adminUsuarioId"]
    return (convite,
            lambda saiu: (201, {"igrejaId": igreja, "adminUsuarioId": conta, "emailEnviado": saiu}),
            _reenvio_do_console(http, headers, igreja, conta),
            lambda saiu: (200, {"emailEnviado": saiu}))


def _mais_um_administrador(engine, http, email, nome) -> tuple:  # noqa: F811
    headers, igreja = _console(engine, http), _igreja(engine)
    convite = http.post(f"/admin/igrejas/{igreja}/admins", headers=headers,
                        json={"nome": nome, "email": email})
    conta = convite.json()["id"]
    return (convite,
            lambda saiu: (201, {"id": conta, "nome": nome, "email": email, "status": "convidado",
                                "emailEnviado": saiu}),
            _reenvio_do_console(http, headers, igreja, conta),
            lambda saiu: (200, {"emailEnviado": saiu}))


TELAS = pytest.mark.parametrize("tela", [_pela_equipe, _igreja_nova, _mais_um_administrador],
                                ids=["equipe", "igreja_nova", "mais_um_administrador"])


@TELAS
def test_convite_para_quem_esta_na_lista(engine, http, rede, tela):  # noqa: F811
    """O e-mail sai, o link abre a conta certa, e ativar vale uma vez, qualquer que seja o link."""
    nome = "Convidada Fictícia"
    convite, esperado, reenviar, no_reenvio = tela(engine, http, NA_LISTA, nome)
    assert _resposta(convite) == esperado(True)
    assert _resposta(reenviar()) == no_reenvio(True)
    assert [email["to"] for email in rede.emails] == [
        [{"email": NA_LISTA, "name": nome, "contactPixelTrackingConsent": False}]] * 2
    primeiro, segundo = _links(rede, "ativar")
    assert _minutos(primeiro) == _minutos(segundo) == 7 * 24 * 60

    sem_ficha = tela is not _pela_equipe  # quem vem do console ainda informa o telefone
    assert _resposta(http.get(f"/auth/invite/{primeiro}")) == (200, {
        "nome": nome, "email": NA_LISTA, "igreja": "Igreja Fictícia", "precisaCadastro": sem_ficha})
    ativacao = {"password": SENHA} | ({"telefone": "20900000011"} if sem_ficha else {})
    assert _resposta(http.post("/auth/activate", json={"token": segundo, **ativacao})) == (
        200, {"status": "ok"})
    for token in (primeiro, segundo):
        assert _resposta(http.get(f"/auth/invite/{token}")) == CONVITE_USADO
        assert _resposta(http.post("/auth/activate", json={"token": token, **ativacao})) == CONVITE_USADO
    assert reenviar().status_code == 409
    assert len(rede.emails) == 2

    entrada = http.post("/auth/login", json={"email": NA_LISTA, "password": SENHA})
    assert entrada.status_code == (403 if tela is _igreja_nova else 200)  # igreja espera aprovação


@TELAS
def test_convite_para_quem_esta_fora_da_lista(engine, http, rede, monkeypatch, tela):  # noqa: F811
    """Nada sai e a tela sabe disso; o acesso fica pronto para reenviar quando a pessoa entrar na lista."""
    convite, esperado, reenviar, no_reenvio = tela(engine, http, FORA, "Convidada Fictícia")
    assert _resposta(convite) == esperado(False)
    assert _resposta(reenviar()) == no_reenvio(False)
    assert rede.emails == []

    monkeypatch.setattr(get_settings(), "brevo_canary_recipients", f"{NA_LISTA}, {FORA.upper()}")
    assert _resposta(reenviar()) == no_reenvio(True)
    [token] = _links(rede, "ativar")
    assert http.get(f"/auth/invite/{token}").json()["email"] == FORA


@TELAS
def test_nome_comprido_tambem_recebe_o_convite(engine, http, rede, tela):  # noqa: F811
    """O cadastro aceita nome de 200 letras; o Brevo recusa o e-mail se o nome passa de 70."""
    nome = "Maria Fictícia " * 8 + "da Silva"
    convite, esperado, reenviar, no_reenvio = tela(engine, http, NA_LISTA, nome)
    assert _resposta(convite) == esperado(True)
    assert _resposta(reenviar()) == no_reenvio(True)
    for email in rede.emails:
        assert email["to"][0]["name"] == nome[:70]
        assert nome in email["textContent"] and nome in email["htmlContent"]


def test_convite_vencido_pede_um_novo_e_o_reenvio_resolve(engine, http, rede, monkeypatch):  # noqa: F811
    with monkeypatch.context() as passado:
        passado.setattr(clerk_service, "_INVITE_TTL_DAYS", -1)
        _, _, reenviar, _ = _pela_equipe(engine, http, NA_LISTA, "Convidada Fictícia")
    reenviar()
    vencido, valido = _links(rede, "ativar")
    assert _resposta(http.get(f"/auth/invite/{vencido}")) == CONVITE_INVALIDO
    assert _resposta(http.post("/auth/activate", json={"token": vencido, "password": SENHA})) == (
        CONVITE_INVALIDO)
    assert http.post("/auth/activate", json={"token": valido, "password": SENHA}).status_code == 200


# --------------------------------------------------------------------------
# Nova senha
# --------------------------------------------------------------------------
def _quem_ja_entra(engine, rede, email) -> dict:  # noqa: F811
    conta = _conta(engine, _igreja(engine), "membro")
    rede.acessos[email] = {"id": f"clerk-{conta['id']}", "senha": "senha-antiga"}
    return conta


class _AnotaResposta:
    """Marca na lista o instante em que a resposta terminou de sair para quem pediu."""

    def __init__(self, app, ordem: list[str]) -> None:
        self.app, self.ordem = app, ordem

    async def __call__(self, scope, receive, send) -> None:
        async def enviar(mensagem) -> None:
            await send(mensagem)
            if mensagem["type"] == "http.response.body" and not mensagem.get("more_body"):
                self.ordem.append("resposta")

        await self.app(scope, receive, enviar)


@pytest.mark.parametrize("email", [NA_LISTA, FORA], ids=["na_lista", "fora_da_lista"])
@pytest.mark.parametrize("com_conta", [False, True], ids=["sem_conta", "com_conta"])
def test_pedir_nova_senha_nao_diz_se_a_conta_existe(engine, http, rede, com_conta, email):  # noqa: F811
    """A resposta é uma só e sai antes de o servidor procurar a conta.

    Depois seria tarde: com conta há gravação no banco e envio, e o cabeçalho
    ``Server-Timing`` conta a quem pediu quanto tempo o servidor e o banco levaram.
    """
    if com_conta:
        _quem_ja_entra(engine, rede, email)
    ordem = rede.ordem = []
    http.app.add_middleware(_AnotaResposta, ordem=ordem)
    event.listen(engine, "before_cursor_execute", lambda _conexao, _cursor, comando, *_:
                 ordem.append("banco") if "password_reset_tokens" in comando else None)

    resposta = http.post("/auth/forgot-password", json={"email": email})
    assert _resposta(resposta) == (200, {"status": "ok"})
    assert ordem == ["resposta", "clerk"] + (["banco"] if com_conta else []) + (
        ["brevo"] if com_conta and email == NA_LISTA else [])
    assert [um["to"] for um in rede.emails] == (
        [[{"email": NA_LISTA, "contactPixelTrackingConsent": False}]] if "brevo" in ordem else [])


@pytest.mark.parametrize(("defeito", "tipo"), [
    ("clerk_sem_json", "JSONDecodeError"),
    ("gravacao_recusada", "ProgrammingError"),
    ("banco_caiu", "OperationalError"),
])
def test_erro_na_nova_senha_nao_sobe_ate_o_servidor(
    engine, http, rede, monkeypatch, caplog, defeito, tipo,  # noqa: F811
):
    """A resposta já saiu: um erro que subisse fecharia a conexão, com outros pedidos nela.

    O registro diz só o tipo, porque a mensagem do banco repete os valores gravados.
    """
    conta = _quem_ja_entra(engine, rede, NA_LISTA)
    if defeito == "clerk_sem_json":
        monkeypatch.setattr(_Rede, "__call__", lambda *_: httpx.Response(200, text="<html></html>"))
    elif defeito == "gravacao_recusada":
        _executar(engine, "alter table password_reset_tokens rename to fora_do_ar")
    else:
        event.listen(engine, "before_cursor_execute", lambda _conexao, cursor, comando, *_: _executar(
            engine, "select pg_terminate_backend(:p)", p=cursor.connection.info.backend_pid,
        ) if "password_reset_tokens" in comando else None)

    servidor = TestClient(http.app)  # levanta aqui o erro que chegaria ao Uvicorn
    resposta = servidor.post("/auth/forgot-password", json={"email": NA_LISTA})
    assert _resposta(resposta) == (200, {"status": "ok"})
    assert rede.emails == []
    [erro] = [um for um in caplog.records if um.levelname == "ERROR"]
    assert erro.name == "pastorai.auth" and tipo in erro.getMessage()
    assert NA_LISTA not in caplog.text and str(conta["id"]) not in caplog.text


def test_link_da_nova_senha_vale_uma_vez_e_vence(engine, http, rede, monkeypatch):  # noqa: F811
    _quem_ja_entra(engine, rede, NA_LISTA)

    def pedir():
        assert http.post("/auth/forgot-password", json={"email": NA_LISTA}).status_code == 200

    def trocar(token, senha=SENHA):
        return _resposta(http.post("/auth/reset-password", json={"token": token, "password": senha}))

    def entrar(senha):
        return http.post("/auth/login", json={"email": NA_LISTA, "password": senha}).status_code

    pedir()
    [token] = _links(rede, "redefinir-senha")
    prazo = get_settings().password_reset_ttl_minutes
    assert _minutos(token) == prazo
    assert f"expira em {prazo} minutos" in rede.emails[0]["textContent"]
    assert trocar(token) == (200, {"status": "ok"})
    assert (entrar(SENHA), entrar("senha-antiga")) == (200, 401)
    assert trocar(token, "outra-senha-ficticia") == LINK_INVALIDO

    monkeypatch.setattr(get_settings(), "password_reset_ttl_minutes", -1)
    pedir()
    assert trocar(_links(rede, "redefinir-senha")[1], "outra-senha-ficticia") == LINK_INVALIDO
    assert entrar(SENHA) == 200
