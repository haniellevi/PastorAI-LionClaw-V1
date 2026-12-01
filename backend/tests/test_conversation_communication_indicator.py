"""Read-only communication preference in the existing inbox projection."""

from types import SimpleNamespace
from uuid import UUID

import pytest

from app.config import get_settings
from app.db.models import Conversation
from app.deps import CurrentUser
from app.routers._common import PaginationParams
from app.routers.conversations import ConversationOut, list_conversations


def conversation(index, pessoa_id):
    return Conversation(
        id=UUID(int=20 + index), igreja_id=UUID(int=1), pessoa_id=pessoa_id,
        telefone="00000000000", estado="humano", ultima_mensagem="Olá",
        nao_lidas=1, assumido_por=UUID(int=2),
    )


@pytest.mark.parametrize(
    ("pessoa_id", "optout", "consentimento", "accepted_version", "blocked"),
    [
        (UUID(int=3), False, True, "v1", False),
        (UUID(int=3), True, True, "v1", True),
        (UUID(int=3), None, None, None, True),
        (None, None, None, None, True),
        (UUID(int=3), False, True, None, True),
        (UUID(int=3), False, False, "v1", True),
        (UUID(int=3), False, True, "v0", True),
        (UUID(int=3), False, True, "reoptin:v1", True),
    ],
)
def test_communication_indicator_preserves_conversation_contract(
    pessoa_id, optout, consentimento, accepted_version, blocked,
):
    conv = conversation(1, pessoa_id)
    result = ConversationOut.from_model(
        conv, nome="Contato", assumido_por_nome="Atendente", tipo="membro",
        sem_interesse=False, optout=optout, consentimento=consentimento,
        accepted_version=accepted_version, current_version="v1",
    ).model_dump()
    assert result.pop("envioBloqueado") is blocked
    assert result == {
        "id": str(conv.id), "telefone": conv.telefone,
        "pessoaId": str(pessoa_id) if pessoa_id else None,
        "nome": "Contato", "estado": "humano", "ultimaMensagem": "Olá",
        "naoLidas": 1, "assumidoPor": str(UUID(int=2)),
        "assumidoPorNome": "Atendente", "assumidoEm": None,
        "esperaDesde": None, "atualizadoEm": None,
        "tipo": "membro", "semInteresse": False,
    }


def test_normal_conversation_list_propagates_contact_preference():
    actor = CurrentUser(
        app_user_id=str(UUID(int=2)), clerk_user_id="fixture",
        igreja_id=str(UUID(int=1)), email="operator@example.invalid",
        nome="Atendente", roles=frozenset({"admin"}),
    )
    version = get_settings().agent_term_version
    rows = [
        (conversation(i, pessoa_id), "Contato", "Atendente", None, "membro", False,
         optout, consentimento, accepted_version)
        for i, (pessoa_id, optout, consentimento, accepted_version) in enumerate([
            (UUID(int=3), False, True, version), (UUID(int=4), True, True, version),
            (UUID(int=5), None, None, None), (None, None, None, None),
        ])
    ]

    class Session:
        def __init__(self):
            self.calls = 0

        def execute(self, statement):
            self.calls += 1
            if self.calls == 1:
                return SimpleNamespace(scalar_one=lambda: len(rows))
            assert any(col["name"] == "optout" for col in statement.column_descriptions)
            assert any(col["name"] == "consentimento" for col in statement.column_descriptions)
            assert any(col["name"] == "accepted_version" for col in statement.column_descriptions)
            return SimpleNamespace(all=lambda: rows)

    db = Session()
    page = list_conversations(
        pagination=PaginationParams(page=1, page_size=20),
        db=db, current_user=actor,
    ).model_dump()
    assert db.calls == 2
    assert page["total"] == 4 and page["page"] == 1 and page["pageSize"] == 20
    assert [item["envioBloqueado"] for item in page["items"]] == [False, True, True, True]
    assert [item["ultimaMensagem"] for item in page["items"]] == ["Olá"] * 4
