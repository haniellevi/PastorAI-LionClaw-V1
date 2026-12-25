"""Consent term and opt-out rules for the WhatsApp agent (delta-040 / US-31/32).

Pure, I/O-free helpers used by the `consent` sub-agent and the orchestrator:

- The agent may always handle name + telefone (granted implicitly when the
  person initiates contact — trg_consent_on_inbound). Collecting ANY field
  beyond those requires an accepted LGPD term of the *current* version.
- A new term version (delta-040) invalidates a prior acceptance: the person
  must re-accept before further data collection.
- Opt-out (US-32 / RNF-06): a person can ask, by WhatsApp, to stop receiving
  communications; this sets pessoas.optout=true and records the withdrawal,
  excluding them from broadcasts.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Iterable
from hashlib import sha256
from uuid import UUID

# Fields the agent can collect WITHOUT an accepted term (LGPD minimisation).
BASELINE_FIELDS: frozenset[str] = frozenset({"nome", "telefone"})

# Complete affirmative replies accepted as a term acceptance.
_ACCEPT_PHRASES: frozenset[str] = frozenset(
    {
        "aceito",
        "aceitar",
        "concordo",
        "sim",
        "autorizo",
        "ok",
        "de acordo",
        "pode sim",
        "sim concordo",
        "eu aceito",
        "sim aceito",
        "ok aceito",
        "claro que sim",
    }
)

# "Aceito?" é pergunta e "ok 👎" é recusa, mesmo com a palavra certa. Só o símbolo
# puro: com o seletor invisível (U+FE0F) na lista, "Aceito ❤" deixaria de valer.
_NOT_ACCEPT_SIGNS: frozenset[str] = frozenset("?❓❔👎❌🚫🙅✖❎⛔🛑✋✗✘🖕")

# Opt-out request phrases (US-32). Generic verbs such as "sair", "parar",
# "cancelar" and "remover" are intentionally accepted only when they refer to
# messages, communications or a recipient list. This avoids interpreting normal
# pastoral/administrative requests ("remover membro", "cancelar reunião") as a
# withdrawal of communication consent.
_COMMUNICATION_CONTEXT = (
    r"(?:mensage(?:m|ns)|comunicad(?:o|os)|comunicaç(?:ão|ões)|avis(?:o|os)|"
    r"notificaç(?:ão|ões)|lista(?:\s+de\s+(?:transmissão|contatos))?)"
)
_OPTOUT_PATTERNS: tuple[str, ...] = (
    rf"\bsair\s+d[ao]\s+{_COMMUNICATION_CONTEXT}\b",
    rf"\b(?:parar|pare)\s+de\s+(?:me\s+)?(?:enviar|mandar|receber)\s+{_COMMUNICATION_CONTEXT}\b",
    rf"\bcancelar\s+(?:o\s+)?(?:envio|recebimento)\s+d(?:e|as?)\s+{_COMMUNICATION_CONTEXT}\b",
    rf"\bremov(?:er|a)\s+(?:me|meu\s+(?:n[uú]mero|contato))\s+d[ao]\s+{_COMMUNICATION_CONTEXT}\b",
    r"\bdescadastrar(?:-me)?\b",
    r"\bopt[\s-]?out\b",
    r"\bn[ãa]o quero mais receber\s*[.!?]?\s*$",
    rf"\bn[ãa]o quero (?:mais\s+)?receber(?:\s+mais)?\s+{_COMMUNICATION_CONTEXT}\b",
    rf"\bn[ãa]o desejo (?:mais\s+)?receber(?:\s+mais)?\s+{_COMMUNICATION_CONTEXT}\b",
    rf"\bn[ãa]o me envie\s+(?:mais\s+)?(?:{_COMMUNICATION_CONTEXT}|nada)\b",
    r"\bn[ãa]o me envie mais\s*[.!?]?\s*$",
)
_OPTOUT_REGEX = re.compile("|".join(_OPTOUT_PATTERNS), re.IGNORECASE)
_TIER_A_OPTOUT_CONFIRMATION_VERSION = "v1"
_TIER_A_OPTOUT_CONFIRMATION_PREFIX = "jev-tier-a-optout-confirmation:"


def requires_term(fields: Iterable[str]) -> bool:
    """True when collecting any of `fields` goes beyond the baseline (term needed)."""
    return any(f not in BASELINE_FIELDS for f in fields)


def needs_reaccept(accepted_version: str | None, current_version: str) -> bool:
    """True when no term is accepted, or the accepted version is outdated.

    Backs delta-040: bumping the term version forces a re-accept before the
    agent may resume collecting data beyond name + telefone.
    """
    if not accepted_version:
        return True
    return accepted_version != current_version


def can_collect_beyond_baseline(
    *, accepted_version: str | None, current_version: str
) -> bool:
    """The agent may collect extra data only with the current term accepted."""
    return not needs_reaccept(accepted_version, current_version)


def is_acceptance(text: str | None) -> bool:
    """Detect an affirmative acceptance of the presented term."""
    if not text:
        return False
    unaccented = "".join(
        char for char in unicodedata.normalize("NFKD", text.casefold())
        if not unicodedata.combining(char)
    )
    if _NOT_ACCEPT_SIGNS.intersection(unaccented):
        return False
    words = re.findall(r"\w+", unaccented)
    if {"mas", "porem", "nao"}.intersection(words):
        return False
    return " ".join(words) in _ACCEPT_PHRASES


def is_optout_request(text: str | None) -> bool:
    """Detect an opt-out request in an inbound message (US-32)."""
    if not text:
        return False
    # Espaços repetidos e linhas vazias valem um só; a quebra entre linhas com texto fica.
    text = "\n".join(" ".join(linha.split()) for linha in text.splitlines() if linha.strip())
    return is_contextual_sair_token(text) or bool(_OPTOUT_REGEX.search(text))


def is_contextual_sair_token(text: str | None) -> bool:
    """Recognize the isolated explicit global opt-out command ``SAIR``."""

    if not isinstance(text, str):
        return False
    normalized = "".join(
        char
        for char in unicodedata.normalize("NFKD", text.casefold())
        if not unicodedata.combining(char)
    )
    return re.fullmatch(r"\s*sair[\s.!?]*", normalized) is not None


def tier_a_optout_confirmation_key(igreja_id: UUID, conversation_id: UUID) -> str:
    """Return the private durable key for one inferred opt-out confirmation."""

    if type(igreja_id) is not UUID or type(conversation_id) is not UUID:
        raise ValueError("identidade inválida para confirmação Tier A")
    seed = f"{igreja_id}:{conversation_id}:{_TIER_A_OPTOUT_CONFIRMATION_VERSION}"
    return (
        f"{_TIER_A_OPTOUT_CONFIRMATION_PREFIX}"
        f"{_TIER_A_OPTOUT_CONFIRMATION_VERSION}:{sha256(seed.encode()).hexdigest()}"
    )


def term_text(current_version: str, igreja_nome: str | None = None) -> str:
    """Render the consent term message presented before extra data collection."""
    quem = igreja_nome or "nossa igreja"
    return (
        f"Antes de continuar, precisamos do seu consentimento (LGPD). Para "
        f"oferecer um acompanhamento pastoral em {quem}, gostaríamos de coletar "
        f"alguns dados além do seu nome e telefone. Você autoriza? "
        f"Responda 'Aceito' para concordar. (Termo {current_version})"
    )


def is_term_text(text: str | None, version: str) -> bool:
    """True se `text` é o termo desta versão, para qualquer nome de igreja."""
    before, after = term_text(version, "\0").split("\0")
    return (
        isinstance(text, str) and text.startswith(before) and text.endswith(after)
    )


def term_delivered_event(version: str) -> str:
    """Evento de agent_conversation_logs que prova que o termo saiu.

    A versão vai no nome porque o log mascara números longos do payload.
    """
    return f"consent_term_delivered:{version}"
