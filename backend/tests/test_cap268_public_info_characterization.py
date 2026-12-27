"""Test the public resolver without loading the agent runtime."""

from pathlib import Path
from runpy import run_path

import pytest


@pytest.fixture
def resolve():
    module = Path(__file__).resolve().parents[1] / "app/agent/read_only_info.py"
    return run_path(str(module))["resolve_public_info_reply"]


def test_plural_question_with_explicit_bairro_uses_public_profile(resolve):
    profile = {
        "endereco_igreja": None,
        "horarios_culto": None,
        "celulas": [
            {"bairro": "Jardim das Nuvens", "nome": "Aurora", "encontro": None},
        ],
    }
    assert "Aurora" in resolve("Tem células no Jardim das Nuvens?", profile)
    assert resolve("Quais células no Jardim das Nuvens?", profile) == resolve(
        "Tem células no Jardim das Nuvens?", profile
    )
    assert "Aurora" not in resolve("Quais células no Bairro Inexistente?", profile)
    assert resolve("Quais células cresceram no bairro?", profile) is None


@pytest.mark.parametrize(
    ("address", "hours", "expected_address", "expected_hours"),
    [
        (
            "Praça do Sol",
            "domingo às 10h",
            "Endereço da igreja: Praça do Sol.",
            "Horário de culto: domingo às 10h.",
        ),
        (
            None,
            "domingo às 10h",
            "Não encontrei o endereço da igreja",
            "Horário de culto: domingo às 10h.",
        ),
        (
            "Praça do Sol",
            None,
            "Endereço da igreja: Praça do Sol.",
            "Não encontrei o horário de culto",
        ),
        (None, None, "Não encontrei o endereço da igreja", "Não encontrei o horário de culto"),
    ],
)
def test_combined_question_returns_each_public_fact_or_its_absence(
    resolve, address, hours, expected_address, expected_hours
):
    profile = {
        "endereco_igreja": address,
        "horarios_culto": hours,
        "celulas": [],
    }
    reply = resolve(
        "Qual o endereço da igreja e quais os horários dos cultos?", profile
    )
    assert expected_address in reply
    assert expected_hours in reply


@pytest.mark.parametrize(
    "question",
    [
        "Quais são as células no Jardim das Nuvens?",
        "Quais células no Jardim das Nuvens",
    ],
)
def test_clear_plural_variants_return_public_cell(resolve, question):
    profile = {
        "celulas": [{"bairro": "Jardim das Nuvens", "nome": "Aurora"}],
    }
    assert "Aurora" in resolve(question, profile)


def test_only_clear_joint_request_adds_address_to_hours(resolve):
    profile = {
        "endereco_igreja": "Praça do Sol",
        "horarios_culto": "domingo às 10h",
        "celulas": [],
    }
    assert resolve("Onde fica a igreja e tem culto domingo", profile) == (
        "Endereço da igreja: Praça do Sol. Horário de culto: domingo às 10h."
    )
    assert resolve("Gostei do endereço da igreja e dos horários dos cultos.", profile) == (
        "Horário de culto: domingo às 10h."
    )


@pytest.mark.parametrize(
    "question",
    [
        "Quais os horários dos cultos e qual o endereço da igreja?",
        "QUE HORAS SÃO OS CULTOS? E ONDE FICA A IGREJA?",
        "Quando tem culto? Onde fica a igreja",
        "Qual o endereço da igreja? E os horários dos cultos?",
        "ONDE FICA A IGREJA? QUE HORAS SÃO OS CULTOS?",
        "Onde fica a igreja e tem culto domingo",
    ],
)
@pytest.mark.parametrize("address", ["Praça do Sol", None])
@pytest.mark.parametrize("hours", ["domingo às 10h", None])
def test_question_order_and_punctuation_preserve_both_facts(resolve, question, address, hours):
    profile = {"endereco_igreja": address, "horarios_culto": hours, "celulas": []}
    reply = resolve(question, profile)
    assert (address or "Não encontrei o endereço da igreja") in reply
    assert (hours or "Não encontrei o horário de culto") in reply


@pytest.mark.parametrize(
    "statement",
    [
        "Gostei do endereço da igreja e dos horários dos cultos.",
        "Gostei dos horários dos cultos e do endereço da igreja.",
        "Anotei os horários dos cultos? E qual o endereço da igreja?",
    ],
)
def test_statement_does_not_activate_combined_reply(resolve, statement):
    profile = {
        "endereco_igreja": "Praça do Sol",
        "horarios_culto": "domingo às 10h",
        "celulas": [],
    }
    assert resolve(statement, profile) == "Horário de culto: domingo às 10h."


def test_combined_question_keeps_public_projection_and_reply_limits(resolve):
    question = "Quais os horários dos cultos? E qual o endereço da igreja?"
    profile = {
        "endereco_igreja": "A" * 400,
        "horarios_culto": "B" * 400,
        "celulas": [],
    }
    reply = resolve(question, profile)
    assert "A" * 400 in reply and "B" * 400 in reply
    assert len(reply) <= 1600
    invalid = {**profile, "endereco_igreja": "A" * 401, "anotacao_privada": "SEGREDO"}
    reply = resolve(question, invalid)
    assert "Não encontrei o endereço" in reply
    assert "SEGREDO" not in reply
    assert "A" * 401 not in reply


def test_resolver_uses_only_the_supplied_church_profile(resolve):
    question = "Qual o endereço da igreja? E os horários dos cultos?"
    first = {
        "endereco_igreja": "Praça do Sol",
        "horarios_culto": "domingo às 10h",
        "celulas": [],
    }
    second = {
        "endereco_igreja": "Praça da Lua",
        "horarios_culto": None,
        "celulas": [],
    }
    assert "Praça do Sol" in resolve(question, first)
    reply = resolve(question, second)
    assert "Praça da Lua" in reply
    assert "Não encontrei o horário" in reply
    assert all(value not in reply for value in ("Praça do Sol", "domingo às 10h"))
