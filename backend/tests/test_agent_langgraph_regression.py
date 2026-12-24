"""Isolated regression tests for the agent runtime on LangGraph 1.2.x.

Covers the gap left when LangGraph was bumped from 1.0.10 to 1.2.14 in
requirements/locks (75ead3c9): existing tests either called ``run_turn_direct``
or monkeypatched ``runtime.run_turn`` inside ``process_inbound_message``.

All tests here run offline with fake SQLAlchemy sessions, fake LLM clients,
fictitious identifiers, and an explicit network-blocking guard.
"""

from __future__ import annotations

import datetime as dt
import importlib.metadata as importlib_metadata
import logging
import socket
import uuid
from copy import deepcopy
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any, get_args, get_type_hints

import pytest
from langgraph.channels import UntrackedValue
from langgraph.runtime import Runtime

from app.agent import graph as graph_module
from app.agent import nodes
from app.agent import runtime as agent_runtime
from app.agent.context import LegacyTermContext, TrustedAgentContext
from app.agent.graph import get_compiled_graph, run_turn, run_turn_direct
from app.agent.nodes import (
    ROUTE_CONSENT,
    ROUTE_HANDOFF,
    ROUTE_ONBOARDING,
    ROUTE_OPTOUT,
    ROUTE_REPORT,
    AgentState,
    AgentTurnInput,
    AgentTurnOutput,
)
from app.db.models import (
    AgentConfig,
    AppUser,
    Celula,
    ConsentRecord,
    Conversation,
    Igreja,
    LlmCredential,
    Message,
    Pessoa,
    UserRole,
)
from app.domain.agent_authz import PrivilegeContext
from app.services.llm import LLMError


class _ScalarResult:
    def __init__(self, value: object) -> None:
        self._value = value

    def scalar_one_or_none(self) -> object:
        return self._value


class _ScalarListResult:
    def __init__(self, values: list[Any]) -> None:
        self._values = list(values)

    def all(self) -> list[Any]:
        return list(self._values)


class _RowsResult:
    def __init__(self, rows: list[Any]) -> None:
        self._rows = list(rows)

    def all(self) -> list[Any]:
        return list(self._rows)

    def scalars(self) -> _ScalarListResult:
        return _ScalarListResult(self._rows)


class _OneResult:
    def __init__(self, row: object) -> None:
        self._row = row

    def one_or_none(self) -> object:
        return self._row


class _IsolatedAgentSession:
    """In-memory fake SQLAlchemy session for offline process_inbound_message tests."""

    def __init__(
        self,
        *,
        conversation: SimpleNamespace,
        pessoa: SimpleNamespace,
        igreja: SimpleNamespace,
        config: SimpleNamespace,
        cred: SimpleNamespace | None = None,
        accepted_consent_version: str | None = "synthetic-v1",
        roles: list[str] | None = None,
        current_created_at: dt.datetime | None = None,
        current_text: str | None = None,
        history: list[tuple[str, str, str]] | None = None,
    ) -> None:
        self.conversation = conversation
        self.pessoa = pessoa
        self.igreja = igreja
        self.config = config
        self.cred = cred
        self.accepted_consent_version = accepted_consent_version
        self.roles = list(roles or [])
        self.current_created_at = current_created_at or dt.datetime(
            2026, 12, 1, 12, 0, tzinfo=dt.UTC
        )
        self.current_text = current_text
        self.history = list(history or [])
        self.added: list[object] = []
        self.commits = 0
        self.flushes = 0

    def execute(self, statement: object, _params: object = None) -> object:
        descriptions = list(getattr(statement, "column_descriptions", []) or [])
        entity = descriptions[0].get("entity") if descriptions else None
        entities = [d.get("entity") for d in descriptions]
        sql_text = str(statement).lower()

        if entity is Conversation:
            return _ScalarResult(self.conversation)
        if entity is Pessoa:
            return _ScalarResult(self.pessoa)
        if entity is Igreja:
            return _ScalarResult(self.igreja)
        if entity is AgentConfig:
            return _ScalarResult(self.config)
        if entity is LlmCredential:
            return _ScalarResult(self.cred)
        if entity is ConsentRecord:
            if self.accepted_consent_version is None:
                return _ScalarResult(None)
            return _ScalarResult(SimpleNamespace(termo_versao=self.accepted_consent_version))
        if entities == [Message, Message] and self.current_text is not None:
            return _OneResult((self.current_created_at, self.current_text))
        if entities == [Message, Message, Message]:
            return _RowsResult(list(reversed(self.history)))
        if entities == [AppUser]:
            user_ids = (
                [self.pessoa.app_user_id]
                if getattr(self.pessoa, "app_user_id", None)
                else []
            )
            return _RowsResult(user_ids)
        if entities == [UserRole]:
            return _RowsResult(list(self.roles))
        if entities == [Celula]:
            return _ScalarResult(None)
        if "conversations" in sql_text:
            return _ScalarResult(self.conversation.id)
        raise AssertionError(f"Consulta inesperada na sessão isolada: {statement}")

    def add(self, obj: object) -> None:
        self.added.append(obj)
        if isinstance(obj, ConsentRecord) and not str(obj.termo_versao).startswith("optout:"):
            self.accepted_consent_version = obj.termo_versao

    def flush(self) -> None:
        self.flushes += 1

    def commit(self) -> None:
        self.commits += 1


class _GraphExecutionProbe:
    """Tracks real compiled-graph invocation/completion vs direct fallback."""

    def __init__(self, caplog: pytest.LogCaptureFixture) -> None:
        self._caplog = caplog
        self.events: list[str] = []
        self.graph_invokes = 0
        self.graph_completions = 0
        self.graph_errors = 0
        self.direct_fallback_calls = 0

    def reset(self) -> None:
        self.events.clear()
        self.graph_invokes = 0
        self.graph_completions = 0
        self.graph_errors = 0
        self.direct_fallback_calls = 0
        self._caplog.clear()

    def assert_compiled_without_fallback(self, *, expected_calls: int = 1) -> None:
        assert self.graph_invokes == expected_calls
        assert self.graph_completions == expected_calls
        assert self.graph_errors == 0
        assert self.direct_fallback_calls == 0
        assert self.events == ["graph_invoke_start", "graph_invoke_success"] * expected_calls
        assert "using direct fallback" not in self._caplog.text

    def assert_not_invoked(self) -> None:
        assert self.graph_invokes == 0
        assert self.graph_completions == 0
        assert self.direct_fallback_calls == 0
        assert self.events == []
        assert "using direct fallback" not in self._caplog.text


class _ObservedGraphProxy:
    def __init__(self, target: Any, probe: _GraphExecutionProbe) -> None:
        self._target = target
        self._probe = probe

    @property
    def checkpointer(self) -> Any:
        return self._target.checkpointer

    @property
    def store(self) -> Any:
        return self._target.store

    def invoke(self, *args: Any, **kwargs: Any) -> Any:
        self._probe.graph_invokes += 1
        self._probe.events.append("graph_invoke_start")
        try:
            result = self._target.invoke(*args, **kwargs)
        except Exception:
            self._probe.graph_errors += 1
            self._probe.events.append("graph_invoke_error")
            raise
        self._probe.graph_completions += 1
        self._probe.events.append("graph_invoke_success")
        return result


def _install_graph_probe(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    *,
    graph_factory: Any | None = None,
) -> _GraphExecutionProbe:
    caplog.set_level(logging.ERROR, logger="pastorai.agent.graph")
    probe = _GraphExecutionProbe(caplog)
    base_factory = graph_factory or graph_module.get_compiled_graph
    real_direct = graph_module._run_turn_direct_validated

    def observed_get_compiled_graph() -> _ObservedGraphProxy:
        return _ObservedGraphProxy(base_factory(), probe)

    def observed_direct(state: AgentState, context: TrustedAgentContext) -> AgentTurnOutput:
        probe.direct_fallback_calls += 1
        probe.events.append("direct_fallback")
        return real_direct(state, context)

    monkeypatch.setattr(graph_module, "get_compiled_graph", observed_get_compiled_graph)
    monkeypatch.setattr(graph_module, "_run_turn_direct_validated", observed_direct)
    return probe


class _ForbiddenLLMClient:
    def __init__(self, *_args: object) -> None:
        raise AssertionError("LLMClient não deveria ser instanciado neste fluxo")


class _FailingFakeLLMClient:
    def __init__(self, *_args: object) -> None:
        pass

    def complete(self, _system: str, _user: str) -> object:
        raise LLMError("falha sintética do provedor")


def _make_fake_llm_client(
    *,
    reply_text: str = "",
    usage: object = None,
    captured: list[tuple[str, str]] | None = None,
    expected_creds: tuple[str, str, str] | None = None,
) -> type:
    class _FakeLLMClient:
        def __init__(self, provedor: str, api_key: str, model: str) -> None:
            if expected_creds is not None:
                assert (provedor, api_key, model) == expected_creds

        def complete(self, system: str, user: str) -> object:
            if captured is not None:
                captured.append((system, user))
            return SimpleNamespace(texto=reply_text, usage=usage)

    return _FakeLLMClient


class _FakeTypedLLMClient:
    def __init__(self, *_args: object) -> None:
        pass

    def complete_typed(
        self, _system: str, _user: str, *, timeout_seconds: float
    ) -> object:
        assert timeout_seconds == 2.5
        return SimpleNamespace(
            handoff=False,
            resposta="Olá, Lucas! Será uma alegria receber você no domingo.",
            usage=SimpleNamespace(prompt_tokens=10, completion_tokens=15),
        )


@dataclass
class _IsolatedTurnFixture:
    igreja_id: uuid.UUID
    conversation_id: uuid.UUID
    pessoa_id: uuid.UUID
    message_id: uuid.UUID
    conversation: SimpleNamespace
    pessoa: SimpleNamespace
    igreja: SimpleNamespace
    config: SimpleNamespace
    cred: SimpleNamespace
    session: _IsolatedAgentSession


@pytest.fixture(autouse=True)
def _isolate_network_and_graph_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    """Block any real outbound network or unmocked LLM client calls."""
    get_compiled_graph.cache_clear()

    def _forbid_network(*_args: object, **_kwargs: object) -> Any:
        raise AssertionError("Rede real proibida nos testes isolados de regressão")

    monkeypatch.setattr(socket, "create_connection", _forbid_network)
    monkeypatch.setattr(socket.socket, "connect", _forbid_network)
    monkeypatch.setattr(agent_runtime, "LLMClient", _forbid_network)
    yield
    get_compiled_graph.cache_clear()


def _trusted_context(
    *,
    conversation_state: str = "ia",
    accepted_version: str | None = "synthetic-v1",
    current_version: str = "synthetic-v1",
    roles: frozenset[str] = frozenset(),
) -> TrustedAgentContext:
    pessoa_id = uuid.UUID("33333333-3333-3333-3333-333333333333")
    return TrustedAgentContext(
        igreja_id=uuid.UUID("11111111-1111-1111-1111-111111111111"),
        conversation_id=uuid.UUID("22222222-2222-2222-2222-222222222222"),
        pessoa_id=pessoa_id,
        conversation_state=conversation_state,
        igreja_nome="Igreja Fictícia",
        privilege=PrivilegeContext(
            pessoa_id=str(pessoa_id),
            tipo="membro" if roles else "visitante",
            roles=roles,
        ),
        legacy_term=LegacyTermContext(accepted_version, current_version),
    )


def _setup_runtime_fakes(
    monkeypatch: pytest.MonkeyPatch,
    *,
    client_cls: type | None = None,
    term_version: str = "synthetic-v1",
) -> tuple[list[dict[str, object]], list[dict[str, object]]]:
    audit_calls: list[dict[str, object]] = []
    usage_calls: list[dict[str, object]] = []

    monkeypatch.setattr(agent_runtime, "require_tenant_scope", lambda *_a, **_k: None)
    monkeypatch.setattr(
        agent_runtime,
        "get_settings",
        lambda: SimpleNamespace(
            agent_trusted_inbound_identity_enabled=False,
            agent_term_version=term_version,
            agent_default_model="fake-model",
        ),
    )
    monkeypatch.setattr(agent_runtime, "decrypt_secret", lambda _v: "fake-secret-key")
    monkeypatch.setattr(
        agent_runtime,
        "log_agent_event",
        lambda _session, **kwargs: audit_calls.append(kwargs),
    )
    monkeypatch.setattr(
        agent_runtime,
        "log_ai_usage",
        lambda _session, **kwargs: usage_calls.append(kwargs),
    )
    if client_cls is not None:
        monkeypatch.setattr(agent_runtime, "LLMClient", client_cls)
    return audit_calls, usage_calls


def _build_isolated_turn(
    *,
    nome: str = "Contato Fictício",
    comportamento: str = "Tom acolhedor fictício.",
    informacoes_publicas: dict[str, Any] | None = None,
    estado: str = "ia",
    cred_modelo: str | None = "fake-model",
    accepted_consent_version: str | None = "synthetic-v1",
    roles: list[str] | None = None,
    current_text: str | None = None,
    history: list[tuple[str, str, str]] | None = None,
    with_app_user: bool = False,
) -> _IsolatedTurnFixture:
    igreja_id = uuid.uuid4()
    conversation_id = uuid.uuid4()
    pessoa_id = uuid.uuid4()
    message_id = uuid.uuid4()

    conversation = SimpleNamespace(
        id=conversation_id,
        igreja_id=igreja_id,
        pessoa_id=pessoa_id,
        estado=estado,
        assumido_por=None,
        assumido_em=None,
        espera_desde=None,
    )
    pessoa = SimpleNamespace(
        id=pessoa_id,
        igreja_id=igreja_id,
        nome=nome,
        subetapa="novo_contato",
        origem=None,
        endereco=None,
        primeiro_contato=None,
        tipo="contato",
        optout=False,
        sem_interesse=False,
        sem_interesse_motivo=None,
        consentimento=False,
        app_user_id=uuid.uuid4() if with_app_user else None,
    )
    igreja = SimpleNamespace(id=igreja_id, nome="Igreja Fictícia")
    config = SimpleNamespace(
        id=uuid.uuid4(),
        igreja_id=igreja_id,
        ativo=True,
        comportamento=comportamento,
        informacoes_publicas=informacoes_publicas,
    )
    cred = SimpleNamespace(
        id=uuid.uuid4(),
        igreja_id=igreja_id,
        validado=True,
        ativo=True,
        provedor="openai",
        modelo=cred_modelo,
        api_key_encrypted="encrypted-fake-key",
    )
    session = _IsolatedAgentSession(
        conversation=conversation,
        pessoa=pessoa,
        igreja=igreja,
        config=config,
        cred=cred,
        accepted_consent_version=accepted_consent_version,
        roles=roles,
        current_text=current_text,
        history=history,
    )
    return _IsolatedTurnFixture(
        igreja_id=igreja_id,
        conversation_id=conversation_id,
        pessoa_id=pessoa_id,
        message_id=message_id,
        conversation=conversation,
        pessoa=pessoa,
        igreja=igreja,
        config=config,
        cred=cred,
        session=session,
    )


# ---------------------------------------------------------------------------
# 1. LangGraph 1.2.x runtime contract & parity across every route
# ---------------------------------------------------------------------------
def test_langgraph_distribution_and_compiled_graph_contract() -> None:
    raw_version = importlib_metadata.version("langgraph")
    major, minor, *_ = (int(part) for part in raw_version.split("."))
    assert (major, minor) >= (1, 2)
    assert (major, minor) < (1, 3)

    graph = get_compiled_graph()
    assert graph.checkpointer is None
    assert graph.store is None
    assert set(AgentTurnInput.__annotations__) == {"texto", "pessoa"}
    assert set(AgentTurnOutput.__annotations__) == {"route", "response", "turn_effects"}
    hint = get_type_hints(AgentState, include_extras=True)["turn_effects"]
    assert isinstance(get_args(hint)[1], UntrackedValue)

    output = graph.invoke(
        {"texto": "oi", "pessoa": {"has_endereco": False}},
        context=_trusted_context(),
    )
    assert set(output) == {"route", "response", "turn_effects"}
    assert output["route"] == ROUTE_ONBOARDING


@pytest.mark.parametrize(
    ("state", "context", "expected_route"),
    [
        (
            {"texto": "oi", "pessoa": {"nome": "Ana Fictícia", "has_endereco": False}},
            _trusted_context(),
            ROUTE_ONBOARDING,
        ),
        (
            {
                "texto": "sou de uma empresa e quero vender um serviço",
                "pessoa": {
                    "subetapa": "novo_contato",
                    "has_endereco": False,
                    "origem": "",
                    "primeiro_contato_set": False,
                },
            },
            _trusted_context(),
            ROUTE_ONBOARDING,
        ),
        (
            {"texto": "oi", "pessoa": {"has_endereco": False}},
            _trusted_context(accepted_version=None),
            ROUTE_CONSENT,
        ),
        (
            {"texto": "Aceito", "pessoa": {"has_endereco": False}},
            _trusted_context(accepted_version=None, current_version="synthetic-v2"),
            ROUTE_CONSENT,
        ),
        (
            {
                "texto": "Relatório: 10 presentes, 2 visitantes, 1 decisão",
                "pessoa": {"has_endereco": False},
            },
            _trusted_context(roles=frozenset({"pastor"})),
            ROUTE_REPORT,
        ),
        (
            {
                "texto": "Relatório: 10 presentes, 2 visitantes, 1 decisão",
                "pessoa": {"has_endereco": False},
            },
            _trusted_context(),
            ROUTE_ONBOARDING,
        ),
        (
            {"texto": "quero sair da lista", "pessoa": {"has_endereco": False}},
            _trusted_context(),
            ROUTE_OPTOUT,
        ),
        (
            {"texto": "quero falar com um pastor", "pessoa": {"has_endereco": False}},
            _trusted_context(),
            ROUTE_HANDOFF,
        ),
        (
            {"texto": "oi", "pessoa": {"has_endereco": False}},
            _trusted_context(conversation_state="humano"),
            ROUTE_HANDOFF,
        ),
    ],
)
def test_compiled_graph_and_direct_fallback_have_full_route_parity(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    state: AgentState,
    context: TrustedAgentContext,
    expected_route: str,
) -> None:
    probe = _install_graph_probe(monkeypatch, caplog)

    compiled = run_turn(deepcopy(state), context=context, use_graph=True)
    probe.assert_compiled_without_fallback()

    direct = run_turn_direct(deepcopy(state), context=context)

    assert compiled == direct
    assert compiled["route"] == expected_route
    assert set(compiled) == {"route", "response", "turn_effects"}


def test_langgraph_injects_real_runtime_instance_and_resets_untracked_effects(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    observed_runtimes: list[tuple[str, Runtime[TrustedAgentContext]]] = []
    real_orchestrator = nodes.orchestrator_node
    real_onboarding = nodes.onboarding_node

    def spy_orchestrator(
        state: AgentState, runtime: Runtime[TrustedAgentContext]
    ) -> AgentState:
        observed_runtimes.append(("orchestrator", runtime))
        return real_orchestrator(state, runtime)

    def spy_onboarding(
        state: AgentState, runtime: Runtime[TrustedAgentContext]
    ) -> AgentState:
        observed_runtimes.append(("onboarding", runtime))
        return real_onboarding(state, runtime)

    monkeypatch.setattr(graph_module, "orchestrator_node", spy_orchestrator)
    monkeypatch.setattr(graph_module, "onboarding_node", spy_onboarding)
    probe = _install_graph_probe(monkeypatch, caplog)

    ctx_a = _trusted_context()
    ctx_b = _trusted_context(roles=frozenset({"lider"}))

    first = run_turn(
        {
            "texto": "sou de uma empresa e quero vender um serviço",
            "pessoa": {"subetapa": "novo_contato", "has_endereco": False},
        },
        context=ctx_a,
    )
    second = run_turn(
        {"texto": "oi", "pessoa": {"nome": "Maria Fictícia", "has_endereco": False}},
        context=ctx_b,
    )

    probe.assert_compiled_without_fallback(expected_calls=2)
    assert first["turn_effects"]["intake_update"]["sem_interesse"] is True
    assert "sem_interesse" not in second["turn_effects"]["intake_update"]
    assert len(observed_runtimes) == 4
    assert all(isinstance(rt, Runtime) for _, rt in observed_runtimes)
    assert observed_runtimes[0][1].context is ctx_a
    assert observed_runtimes[1][1].context is ctx_a
    assert observed_runtimes[2][1].context is ctx_b
    assert observed_runtimes[3][1].context is ctx_b


# ---------------------------------------------------------------------------
# 2. Critical runtime flows traversing process_inbound_message -> LangGraph
# ---------------------------------------------------------------------------
def test_process_inbound_onboarding_runs_real_langgraph_and_fake_llm(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    persisted_text = "Quero pedir oração pela minha família."
    turn = _build_isolated_turn(
        nome="Maria Fictícia",
        comportamento=(
            "Tom acolhedor fictício.\n"
            "[informacoes_publicas]\n"
            "celula = Bairro Fictício | Líder Fictício (00 90000-0000) | Rua Fictícia 10\n"
            "[/informacoes_publicas]\n"
            "Responda com brevidade."
        ),
        current_text=persisted_text,
        history=[
            ("in", "contato", "Olá, tudo bem?"),
            ("out", "ia", "Olá! Como posso ajudar?"),
        ],
    )
    captured_prompts: list[tuple[str, str]] = []
    usage_obj = SimpleNamespace(prompt_tokens=12, completion_tokens=18)
    fake_client = _make_fake_llm_client(
        reply_text="Olá, Maria! Vamos orar pela sua família.",
        usage=usage_obj,
        captured=captured_prompts,
        expected_creds=("openai", "fake-secret-key", "fake-model"),
    )
    audit_calls, usage_calls = _setup_runtime_fakes(monkeypatch, client_cls=fake_client)
    probe = _install_graph_probe(monkeypatch, caplog)

    result = agent_runtime.process_inbound_message(
        turn.session,
        igreja_id=turn.igreja_id,
        conversation_id=turn.conversation_id,
        texto="texto do caller ignorado pela ancora",
        inbound_message_id=turn.message_id,
        provider_message_id="msg-ficticia-1",
    )

    probe.assert_compiled_without_fallback()
    assert result == agent_runtime.AgentTurnResult(
        handled=True,
        route=ROUTE_ONBOARDING,
        response="Olá, Maria! Vamos orar pela sua família.",
        suppressed=False,
        tools_executed=[],
    )
    assert turn.pessoa.origem == "whatsapp"
    assert turn.pessoa.primeiro_contato is not None
    assert turn.session.commits == 1
    assert [call["evento"] for call in audit_calls] == ["intake", "onboarding"]
    assert len(usage_calls) == 1
    assert usage_calls[0]["ferramenta"] == ROUTE_ONBOARDING
    assert usage_calls[0]["usage"] is usage_obj
    assert len(captured_prompts) == 1
    user_payload = captured_prompts[0][1]
    assert persisted_text in user_payload
    assert "Olá, tudo bem?" in user_payload
    assert "informacoes_publicas" not in user_payload
    assert "Rua Fictícia 10" not in user_payload


def test_process_inbound_falls_back_to_graph_draft_on_fake_llm_error(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    turn = _build_isolated_turn(nome="Maria Fictícia", current_text="Oi!")
    audit_calls, usage_calls = _setup_runtime_fakes(
        monkeypatch, client_cls=_FailingFakeLLMClient
    )
    probe = _install_graph_probe(monkeypatch, caplog)

    result = agent_runtime.process_inbound_message(
        turn.session,
        igreja_id=turn.igreja_id,
        conversation_id=turn.conversation_id,
        texto="Oi!",
        inbound_message_id=turn.message_id,
        provider_message_id="msg-ficticia-2",
    )

    probe.assert_compiled_without_fallback()
    assert result.handled is True
    assert result.route == ROUTE_ONBOARDING
    assert result.response == "Olá, Maria! Que bom falar com você! Como posso te ajudar?"
    assert turn.pessoa.origem == "whatsapp"
    assert [call["evento"] for call in audit_calls] == ["intake", "onboarding"]
    assert usage_calls == []
    assert turn.session.commits == 1


def test_process_inbound_public_info_short_circuits_after_real_langgraph(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    turn = _build_isolated_turn(
        informacoes_publicas={
            "endereco_igreja": "Rua Fictícia, 100",
            "horarios_culto": "Domingo, 19:00",
            "celulas": [],
        },
        current_text="Qual é o horário do culto?",
    )
    audit_calls, usage_calls = _setup_runtime_fakes(
        monkeypatch, client_cls=_ForbiddenLLMClient
    )
    probe = _install_graph_probe(monkeypatch, caplog)

    result = agent_runtime.process_inbound_message(
        turn.session,
        igreja_id=turn.igreja_id,
        conversation_id=turn.conversation_id,
        texto="Qual é o horário do culto?",
        inbound_message_id=turn.message_id,
        provider_message_id="msg-ficticia-3",
    )

    probe.assert_compiled_without_fallback()
    assert result == agent_runtime.AgentTurnResult(
        handled=True,
        route=ROUTE_ONBOARDING,
        response="Horário de culto: Domingo, 19:00.",
        suppressed=False,
    )
    # Consulta pública retorna antes de _apply_intake e antes dos eventos do grafo.
    assert turn.pessoa.origem is None
    assert turn.pessoa.primeiro_contato is None
    assert audit_calls == [
        {
            "igreja_id": turn.igreja_id,
            "evento": "agent_public_info_reply",
            "payload": {},
            "conversation_id": turn.conversation_id,
        }
    ]
    assert usage_calls == []
    assert turn.session.commits == 1


def test_process_inbound_consent_flow_presents_and_accepts_via_real_langgraph(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    turn = _build_isolated_turn(
        informacoes_publicas={
            "endereco_igreja": "Rua Fictícia, 100",
            "horarios_culto": "Domingo, 19:00",
            "celulas": [],
        },
        accepted_consent_version=None,
        current_text="Qual é o horário do culto?",
    )
    audit_calls, usage_calls = _setup_runtime_fakes(
        monkeypatch, client_cls=_ForbiddenLLMClient
    )
    probe = _install_graph_probe(monkeypatch, caplog)

    presented = agent_runtime.process_inbound_message(
        turn.session,
        igreja_id=turn.igreja_id,
        conversation_id=turn.conversation_id,
        texto="Qual é o horário do culto?",
        inbound_message_id=turn.message_id,
        provider_message_id="msg-ficticia-4a",
    )

    probe.assert_compiled_without_fallback()
    assert presented.handled is True
    assert presented.route == ROUTE_CONSENT
    assert "Termo" in (presented.response or "") or "consent" in (
        presented.response or ""
    ).lower()
    assert "Domingo, 19:00" not in (presented.response or "")
    assert turn.pessoa.consentimento is False
    assert [call["evento"] for call in audit_calls] == ["intake", "consent_presented"]
    assert usage_calls == []

    # Turno seguinte: aceite explícito persiste ConsentRecord via runtime + LangGraph.
    # O termo do turno anterior saiu; sem isso o aceite não vale (test_whatsapp_equipe).
    monkeypatch.setattr(agent_runtime, "_term_was_delivered", lambda *_a, **_k: True)
    probe.reset()
    audit_calls.clear()
    turn.session.current_text = "Aceito"
    accepted = agent_runtime.process_inbound_message(
        turn.session,
        igreja_id=turn.igreja_id,
        conversation_id=turn.conversation_id,
        texto="Aceito",
        inbound_message_id=turn.message_id,
        provider_message_id="msg-ficticia-4b",
    )

    probe.assert_compiled_without_fallback()
    assert accepted.handled is True
    assert accepted.route == ROUTE_CONSENT
    assert "consentimento foi registrado" in (accepted.response or "").lower()
    assert turn.pessoa.consentimento is True
    assert any(
        isinstance(obj, ConsentRecord) and obj.termo_versao == "synthetic-v1"
        for obj in turn.session.added
    )
    assert [call["evento"] for call in audit_calls] == ["intake", "consent_accepted"]
    assert usage_calls == []


def test_process_inbound_report_capture_respects_ministerial_privilege_in_langgraph(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    turn = _build_isolated_turn(
        roles=["pastor"],
        with_app_user=True,
        current_text="Relatório: 10 presentes, 2 visitantes, 1 decisão",
    )
    audit_calls, usage_calls = _setup_runtime_fakes(
        monkeypatch, client_cls=_ForbiddenLLMClient
    )
    probe = _install_graph_probe(monkeypatch, caplog)

    ministerial = agent_runtime.process_inbound_message(
        turn.session,
        igreja_id=turn.igreja_id,
        conversation_id=turn.conversation_id,
        texto="Relatório: 10 presentes, 2 visitantes, 1 decisão",
        inbound_message_id=turn.message_id,
        provider_message_id="msg-ficticia-5a",
    )

    probe.assert_compiled_without_fallback()
    assert ministerial.handled is True
    assert ministerial.route == ROUTE_REPORT
    assert ministerial.tools_executed == []
    assert "10 presentes, 2 visitantes, 1 decisões" in (ministerial.response or "")
    assert "confirmação humana" in (ministerial.response or "")
    assert [call["evento"] for call in audit_calls] == ["intake", "report_captured"]
    assert usage_calls == []

    # Sem papel ministerial, a mesma frase não pode rotear para report_capture.
    non_min_prompts: list[tuple[str, str]] = []
    probe.reset()
    audit_calls.clear()
    turn.session.roles = []
    monkeypatch.setattr(
        agent_runtime,
        "LLMClient",
        _make_fake_llm_client(reply_text="Como posso ajudar?", captured=non_min_prompts),
    )

    non_ministerial = agent_runtime.process_inbound_message(
        turn.session,
        igreja_id=turn.igreja_id,
        conversation_id=turn.conversation_id,
        texto="Relatório: 10 presentes, 2 visitantes, 1 decisão",
        inbound_message_id=turn.message_id,
        provider_message_id="msg-ficticia-5b",
    )

    probe.assert_compiled_without_fallback()
    assert non_ministerial.route == ROUTE_ONBOARDING
    assert len(non_min_prompts) == 1
    assert [call["evento"] for call in audit_calls] == ["intake", "onboarding"]


def test_process_inbound_business_topic_neither_marks_nor_silences_the_person(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    turn = _build_isolated_turn(
        current_text="sou de uma empresa e quero vender um serviço"
    )
    audit_calls, _usage_calls = _setup_runtime_fakes(
        monkeypatch, client_cls=_make_fake_llm_client()
    )
    probe = _install_graph_probe(monkeypatch, caplog)

    first = agent_runtime.process_inbound_message(
        turn.session,
        igreja_id=turn.igreja_id,
        conversation_id=turn.conversation_id,
        texto="sou de uma empresa e quero vender um serviço",
        inbound_message_id=turn.message_id,
        provider_message_id="msg-ficticia-6a",
    )

    probe.assert_compiled_without_fallback()
    assert first.handled is True
    assert first.route == ROUTE_ONBOARDING
    assert turn.pessoa.sem_interesse is False
    assert turn.pessoa.sem_interesse_motivo is None
    assert turn.pessoa.origem == "whatsapp"
    assert [call["evento"] for call in audit_calls] == ["intake", "onboarding"]

    probe.reset()
    turn.session.current_text = "oi novamente"

    second = agent_runtime.process_inbound_message(
        turn.session,
        igreja_id=turn.igreja_id,
        conversation_id=turn.conversation_id,
        texto="oi novamente",
        inbound_message_id=turn.message_id,
        provider_message_id="msg-ficticia-6b",
    )

    probe.assert_compiled_without_fallback()
    assert second.suppressed is False
    assert second.response


def test_process_inbound_stays_silent_for_person_already_marked_csim(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """O gate sem_interesse suprime antes de tocar o grafo ou o LLM."""
    turn = _build_isolated_turn(current_text="oi novamente")
    turn.pessoa.sem_interesse = True
    audit_calls, _usage_calls = _setup_runtime_fakes(
        monkeypatch, client_cls=_make_fake_llm_client()
    )
    probe = _install_graph_probe(monkeypatch, caplog)

    result = agent_runtime.process_inbound_message(
        turn.session,
        igreja_id=turn.igreja_id,
        conversation_id=turn.conversation_id,
        texto="oi novamente",
        inbound_message_id=turn.message_id,
        provider_message_id="msg-ficticia-6c",
    )

    probe.assert_not_invoked()
    assert result.handled is True
    assert result.suppressed is True
    assert result.reason == "sem_interesse"
    assert turn.pessoa.sem_interesse is True
    assert [call["evento"] for call in audit_calls] == ["agent_suppressed_csim"]


def test_process_inbound_deferred_tier_a_plan_runs_real_langgraph_and_applies_plan(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    turn = _build_isolated_turn(
        nome="Lucas Fictício",
        current_text="Quero visitar a igreja no domingo.",
    )
    audit_calls, usage_calls = _setup_runtime_fakes(
        monkeypatch, client_cls=_FakeTypedLLMClient
    )
    probe = _install_graph_probe(monkeypatch, caplog)

    prepared = agent_runtime.process_inbound_message(
        turn.session,
        igreja_id=turn.igreja_id,
        conversation_id=turn.conversation_id,
        texto="Quero visitar a igreja no domingo.",
        inbound_message_id=turn.message_id,
        provider_message_id="msg-ficticia-7",
        defer_onboarding_plan=True,
    )

    probe.assert_compiled_without_fallback()
    assert prepared.handled is True
    assert prepared.route == ROUTE_ONBOARDING
    assert prepared.plan is not None
    # Efeitos adiados ainda não podem ter sido persistidos antes do apply_agent_turn_plan.
    assert turn.pessoa.origem is None
    assert audit_calls == []

    typed_output = agent_runtime.reply_tier_a_plan_with_llm(
        prepared.plan,
        timeout_seconds=2.5,
    )
    assert typed_output is not None

    applied = agent_runtime.apply_agent_turn_plan(
        turn.session,
        plan=prepared.plan,
        response=typed_output.resposta,
        usage=typed_output.usage,
        decision_payload={"handoff": False},
    )

    assert applied.handled is True
    assert applied.route == ROUTE_ONBOARDING
    assert applied.response == "Olá, Lucas! Será uma alegria receber você no domingo."
    assert turn.pessoa.origem == "whatsapp"
    assert turn.pessoa.primeiro_contato is not None
    assert [call["evento"] for call in audit_calls] == [
        "jev_tier_a_decision",
        "intake",
        "onboarding",
    ]
    assert len(usage_calls) == 1

    # Com termo pendente, defer_onboarding_plan cai em tier_a_legacy_route via LangGraph.
    probe.reset()
    turn.session.accepted_consent_version = None
    legacy = agent_runtime.process_inbound_message(
        turn.session,
        igreja_id=turn.igreja_id,
        conversation_id=turn.conversation_id,
        texto="Quero visitar a igreja no domingo.",
        inbound_message_id=turn.message_id,
        provider_message_id="msg-ficticia-7b",
        defer_onboarding_plan=True,
    )
    probe.assert_compiled_without_fallback()
    assert legacy == agent_runtime.AgentTurnResult(
        handled=False,
        route=ROUTE_CONSENT,
        reason="tier_a_legacy_route",
    )


def test_process_inbound_deferred_tier_a_public_info_runs_real_langgraph(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    turn = _build_isolated_turn(
        informacoes_publicas={
            "endereco_igreja": "Rua Fictícia, 200",
            "horarios_culto": "Quarta, 20:00",
            "celulas": [],
        },
        current_text="Qual é o horário do culto?",
    )
    audit_calls, usage_calls = _setup_runtime_fakes(
        monkeypatch, client_cls=_ForbiddenLLMClient
    )
    probe = _install_graph_probe(monkeypatch, caplog)

    prepared = agent_runtime.process_inbound_message(
        turn.session,
        igreja_id=turn.igreja_id,
        conversation_id=turn.conversation_id,
        texto="Qual é o horário do culto?",
        inbound_message_id=turn.message_id,
        provider_message_id="msg-ficticia-7c",
        defer_onboarding_plan=True,
    )

    probe.assert_compiled_without_fallback()
    assert prepared.handled is True
    assert prepared.route == ROUTE_ONBOARDING
    assert prepared.plan is not None
    assert prepared.plan.public_info_reply is True
    assert prepared.plan.draft_response == "Horário de culto: Quarta, 20:00."
    assert turn.pessoa.origem is None

    applied = agent_runtime.apply_agent_turn_plan(
        turn.session,
        plan=prepared.plan,
        response=prepared.plan.draft_response,
        decision_payload={"handoff": False},
    )

    assert applied == agent_runtime.AgentTurnResult(
        handled=True,
        route=ROUTE_ONBOARDING,
        response="Horário de culto: Quarta, 20:00.",
    )
    assert turn.pessoa.origem is None
    assert [call["evento"] for call in audit_calls] == [
        "jev_tier_a_decision",
        "agent_public_info_reply",
    ]
    assert usage_calls == []


def test_process_inbound_graph_failure_falls_back_with_exact_parity(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    class _BrokenStatelessGraphStub:
        checkpointer = None
        store = None

        def invoke(self, *_args: object, **_kwargs: object) -> object:
            raise RuntimeError("falha sintética do grafo LangGraph")

    def _run_case(*, fail_compiled_graph: bool) -> tuple[Any, str | None, list[str]]:
        turn = _build_isolated_turn(
            nome="Pedro Fictício",
            current_text="Oi, quero conhecer a igreja.",
        )
        audit_calls, _usage_calls = _setup_runtime_fakes(
            monkeypatch, client_cls=_make_fake_llm_client()
        )
        get_compiled_graph.cache_clear()
        probe = _install_graph_probe(
            monkeypatch,
            caplog,
            graph_factory=(lambda: _BrokenStatelessGraphStub())
            if fail_compiled_graph
            else None,
        )

        res = agent_runtime.process_inbound_message(
            turn.session,
            igreja_id=turn.igreja_id,
            conversation_id=turn.conversation_id,
            texto="Oi, quero conhecer a igreja.",
            inbound_message_id=turn.message_id,
            provider_message_id="msg-ficticia-8",
        )
        if fail_compiled_graph:
            assert probe.events == [
                "graph_invoke_start",
                "graph_invoke_error",
                "direct_fallback",
            ]
            assert probe.graph_invokes == 1
            assert probe.graph_completions == 0
            assert probe.graph_errors == 1
            assert probe.direct_fallback_calls == 1
            assert "LangGraph turn failed; using direct fallback" in caplog.text
        else:
            probe.assert_compiled_without_fallback()

        return res, turn.pessoa.origem, [call["evento"] for call in audit_calls]

    compiled_outcome = _run_case(fail_compiled_graph=False)
    fallback_outcome = _run_case(fail_compiled_graph=True)

    assert compiled_outcome == fallback_outcome
    assert compiled_outcome[0].handled is True
    assert compiled_outcome[0].route == ROUTE_ONBOARDING
    assert compiled_outcome[0].response == (
        "Olá, Pedro! Que bom falar com você! Como posso te ajudar?"
    )
    assert compiled_outcome[1] == "whatsapp"
    assert compiled_outcome[2] == ["intake", "onboarding"]


def test_process_inbound_persistent_graph_stub_blocks_fallback_fail_closed(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    class _BrokenPersistentGraphStub:
        checkpointer = object()
        store = None

        def invoke(self, *_args: object, **_kwargs: object) -> object:
            raise RuntimeError("falha sintética com fronteira persistente")

    turn = _build_isolated_turn(
        nome="Pedro Fictício",
        current_text="Oi, quero conhecer a igreja.",
    )
    audit_calls, usage_calls = _setup_runtime_fakes(
        monkeypatch, client_cls=_ForbiddenLLMClient
    )
    probe = _install_graph_probe(
        monkeypatch,
        caplog,
        graph_factory=lambda: _BrokenPersistentGraphStub(),
    )

    with pytest.raises(RuntimeError, match="falha sintética com fronteira persistente"):
        agent_runtime.process_inbound_message(
            turn.session,
            igreja_id=turn.igreja_id,
            conversation_id=turn.conversation_id,
            texto="Oi, quero conhecer a igreja.",
            inbound_message_id=turn.message_id,
            provider_message_id="msg-ficticia-9",
        )

    assert probe.events == ["graph_invoke_start", "graph_invoke_error"]
    assert probe.graph_invokes == 1
    assert probe.graph_completions == 0
    assert probe.graph_errors == 1
    assert probe.direct_fallback_calls == 0
    assert "direct fallback blocked" in caplog.text
    assert turn.pessoa.origem is None
    assert turn.session.commits == 0
    assert audit_calls == []
    assert usage_calls == []
