"""Atendimento de Conhecimento para ligação posterior ao canal."""

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal, Protocol
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.datas import hoje_da_igreja
from app.db.models import Conversation
from app.domain.conversations import can_access_inbox
from app.services.conhecimento import consultar_publico_do_robo, rows
from app.services.conversation_handoff import fence_agent_replies_for_handoff

_AVISO = "Não encontrei essa informação nos documentos da igreja. Vou encaminhar sua dúvida para a equipe."
Resultado = Literal["desabilitado", "aviso_pendente", "bloqueado", "encaminhado"]


@dataclass(frozen=True)
class ChaveEncaminhamento:
    """Identificadores do servidor vinculados ao mesmo turno e tenant."""

    igreja_id: UUID
    conversa_id: UUID
    pessoa_id: UUID
    turno_id: UUID


class PortasAtendimento(Protocol):
    def avisar_uma_vez(self, chave: ChaveEncaminhamento, texto: str) -> bool | None:
        """Revalidar gates, identidade do turno e consentimento antes do envio.

        Usar chave persistida. True exige aviso confirmado, inclusive por
        recibo anterior. Não reenviar em caso de transporte ambíguo.
        """
        ...

    def autorizar(self, db: Session, chave: ChaveEncaminhamento) -> bool:
        """Revalidar turno, contato e consentimento na sessão da transferência."""
        ...

    def transferir_uma_vez(
        self, chave: ChaveEncaminhamento, aplicar: Callable[[Session], Resultado]
    ) -> Resultado:
        """Serializar por chave em sessão tenant-scoped e persistir efeito e recibo.

        Devolver recibo anterior sem executar novamente. Erros devem reverter
        efeito e recibo juntos. O callback nunca envia mensagem.
        """
        ...


def buscar(db: Session, igreja_id: UUID, consulta: str, *, habilitado: bool = False) -> list[dict]:
    if habilitado is not True:
        return []
    return consultar_publico_do_robo(db, igreja_id, consulta)


def _responsavel(db: Session, igreja_id: UUID) -> UUID | None:
    candidatos = rows(
        db,
        """with vigentes as (
            select pessoa_id,count(*) over () as total from responsabilidades_setor
            where igreja_id=:t and setor='conhecimento_oficial' and anulada_em is null
              and inicio<=:em and (fim is null or fim>:em)
        ), contas as (
            select u.id,count(*) over () as total
            from vigentes v join pessoas p on p.igreja_id=:t and p.id=v.pessoa_id
            join app_users u on u.igreja_id=p.igreja_id and u.pessoa_id=p.id
            where v.total=1 and p.arquivada_em is null
              and u.status='ativo' and u.clerk_user_id is not null
        )
        select u.id,r.papel from contas u join user_roles r
          on r.igreja_id=:t and r.user_id=u.id where u.total=1""",
        t=igreja_id,
        em=hoje_da_igreja(),
    )
    if candidatos and can_access_inbox(r["papel"] for r in candidatos):
        return candidatos[0]["id"]
    return None


def encaminhar(
    chave: ChaveEncaminhamento, portas: PortasAtendimento, *, habilitado: bool = False
) -> Resultado:
    """Avise primeiro. Só aplique o handoff após confirmação do aviso."""
    if habilitado is not True:
        return "desabilitado"
    if portas.avisar_uma_vez(chave, _AVISO) is not True:
        return "aviso_pendente"

    def aplicar(db: Session) -> Resultado:
        conv = db.execute(
            select(Conversation).where(
                Conversation.igreja_id == chave.igreja_id,
                Conversation.id == chave.conversa_id,
                Conversation.pessoa_id == chave.pessoa_id,
            ).with_for_update().execution_options(populate_existing=True)
        ).scalar_one_or_none()
        if (
            conv is None or conv.estado != "ia" or conv.assumido_por is not None
            or portas.autorizar(db, chave) is not True
        ):
            return "bloqueado"

        destino = _responsavel(db, chave.igreja_id)
        agora = datetime.now(UTC)
        fence_agent_replies_for_handoff(db, igreja_id=chave.igreja_id, conversation_id=chave.conversa_id)
        conv.estado = "humano"
        conv.assumido_por = destino
        conv.assumido_em = agora if destino else None
        conv.espera_desde = None if destino else agora
        return "encaminhado"

    return portas.transferir_uma_vez(chave, aplicar)
