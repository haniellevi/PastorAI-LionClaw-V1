"""Phone normalization for tenant-scoped contact dedupe.

A contact is unique per (telefone, igreja). To make the dedupe reliable
regardless of how the number was typed (spaces, dashes, parentheses, leading
"+"), we reduce every number to a canonical digits-only key used for the
existence check. The original, human-friendly value is preserved as typed.

The normalization mirrors the SQL `regexp_replace(telefone, '\\D', '', 'g')`
used in the dedupe query, so the Python and database views of a number agree.
"""

from __future__ import annotations

import re

_NON_DIGITS = re.compile(r"\D+")

# Só separadores de quem digita um telefone; qualquer outro caractere invalida.
_PHONE_SEPARATORS = re.compile(r"[ ().\-]")
# [55] + DDD que existe + celular (9 dígitos) ou número de 8 dígitos.
_EXACT_BR_PHONE = re.compile(
    r"(55)?"
    r"(1[1-9]|2[12478]|3[1-578]|4[1-9]|5[1345]|6[1-9]|7[134579]|8[1-9]|9[1-9])"
    r"(9[0-9]{8}|[2-9][0-9]{7})"
)


def normalize_phone(raw: str) -> str:
    """Return a canonical Brazilian digits-only key for `raw`.

    Beyond dropping non-digits, this canonicalizes the two ways the *same*
    Brazilian mobile shows up, so dedupe is reliable regardless of source:
      - drops the `55` country code (present on WhatsApp JIDs / E.164 input);
      - re-inserts the 9th digit that WhatsApp frequently omits on mobiles.

    So `89 99431-5927`, `+55 89 99431-5927` and the WhatsApp JID `558994315927`
    all reduce to the same key `89994315927`. Returns "" when no digit present.

    Note: a 10-digit local number is treated as a mobile missing the 9th digit
    (the dominant case for this WhatsApp-first product); 8-digit landlines are
    rare here and would gain a spurious 9 — acceptable for contact dedupe.
    """
    digits = _NON_DIGITS.sub("", raw or "")
    if not digits:
        return ""
    # Drop the +55 country code (E.164 / WhatsApp JID) when present.
    if len(digits) > 11 and digits.startswith("55"):
        digits = digits[2:]
    # DDD + 8 digits -> mobile missing the leading 9; re-insert it.
    if len(digits) == 10:
        digits = digits[:2] + "9" + digits[2:]
    return digits


def phone_suffix(canonical: str) -> str:
    """Last 8 digits of a canonical phone — a cheap SQL pre-filter for dedupe.

    The subscriber's last 8 digits are stable across the +55 and 9th-digit
    variations, so a query can narrow candidates by this suffix and then confirm
    a full canonical match in Python.
    """
    return canonical[-8:] if canonical else ""


def exact_br_phone(raw: str | None, *, require_country: bool = False) -> str | None:
    """Número completo (``55`` + DDD + assinante) de UM telefone, ou ``None``.

    É a chave de quem pode receber WhatsApp, por isso é mais rígida que
    ``normalize_phone``: aquela dá o nono dígito a todo número de 8 dígitos e
    pode juntar fixo e celular. Aqui só ganha o 9 quem começa em 6-9 (celular
    antigo); 2-5 é fixo e nunca muda. O que não for um telefone brasileiro
    inteiro (código interno, outro país, texto) é ``None``.

    ``require_country`` exige o 55. Use com número que veio do WhatsApp, que
    sempre traz o país: sem isso um estrangeiro de 11 dígitos pareceria um DDD.
    """
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if text.startswith("+"):
        text, require_country = text[1:], True
    match = _EXACT_BR_PHONE.fullmatch(_PHONE_SEPARATORS.sub("", text))
    if match is None or (require_country and match[1] is None):
        return None
    ddd, subscriber = match[2], match[3]
    if len(subscriber) == 8 and subscriber[0] in "6789":
        subscriber = f"9{subscriber}"
    return f"55{ddd}{subscriber}"
