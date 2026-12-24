"""Projeção do detalhe de Enviar e regra de registro (CAP58c E4 e E5).

Sem I/O, persistência ou rotas. O serviço fornece a pessoa, quem está pedindo,
o conjunto completo de decisões persistidas e os autores já resolvidos; este
módulo não comprova a origem dos dados. Uma consulta que falhou ou um histórico
não carregado não pode virar uma lista vazia.

``avaliar_escrita`` é a regra única de registro: o GET a publica em ``escrita``
e o POST a cumpre, para a tela nunca oferecer o que o servidor recusa. Decisões
D1-B1 (só "não apto" ou confirmação da indicação administrativa), D3 (nada muda
``apto_lider``) e D4-R1 (corrige-se com um registro novo, ligado ao anterior).
"""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Literal
from uuid import UUID

VERSAO_REGRAS = "enviar-sem-criterios-v0"
CONTRATO = "enviar-detalhe-v1"
# O consumidor publicado usa Number.isSafeInteger para a ordem.
MAX_ORDEM = 2**53 - 1
MAX_MOTIVO = 300
# União explícita dos espaços reconhecidos pelo trim da UI e pelo strip do Python,
# também usada pela migration E3. O leitor rejeita motivo não canônico; não o reescreve.
# Quem apara é só ``motivo_canonico``, na entrada do registro.
MOTIVO_ESPACOS = (
    "\u0009\u000a\u000b\u000c\u000d\u001c\u001d\u001e\u001f\u0020\u0085\u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)


@dataclass(frozen=True, slots=True)
class PessoaDetalhe:
    id: UUID
    nome: str
    arquivada: bool
    csim: bool
    apto_lider: bool


@dataclass(frozen=True, slots=True)
class AtorDetalhe:
    """Quem consulta ou registra, já resolvido pelo servidor.

    ``pessoa_id`` é a pessoa vinculada ao usuário. ``autor_de_solicitacao`` diz se
    ela tem solicitação de célula ainda aberta sobre a pessoa avaliada.
    """

    pessoa_id: UUID | None
    autor_de_solicitacao: bool


@dataclass(frozen=True, slots=True)
class DecisaoRegistrada:
    id: UUID
    ordem: int
    decisao: Literal["apto", "nao_apto"]
    origem: Literal["avaliacao", "legado"]
    motivo: str
    autor_id: UUID
    autor_nome: str | None
    criada_em: datetime
    versao_regras: str
    retifica_avaliacao_id: UUID | None


def motivo_canonico(texto: str) -> str:
    """O motivo como fica guardado, ou ``ValueError`` com o recado para a tela.

    O recado nunca repete o texto digitado.
    """
    motivo = texto.strip(MOTIVO_ESPACOS)
    if not motivo:
        raise ValueError("Informe o motivo da decisão")
    if len(motivo) > MAX_MOTIVO:
        raise ValueError(f"O motivo pode ter até {MAX_MOTIVO} caracteres")
    # O banco não guarda caractere nulo nem meio emoji (par UTF-16 cortado).
    try:
        motivo.encode("utf-8")
        guardavel = "\x00" not in motivo
    except UnicodeEncodeError:
        guardavel = False
    if not guardavel:
        raise ValueError(
            "O texto tem um caractere invisível que não pode ser salvo. "
            "Cole de novo sem formatação."
        )
    return motivo


def decisao_vigente(decisoes: Sequence[DecisaoRegistrada]) -> DecisaoRegistrada | None:
    """A de maior ``ordem`` do servidor [C3]; nunca por data nem identificador."""
    return max(decisoes, key=lambda decisao: decisao.ordem, default=None)


def avaliar_escrita(
    pessoa: PessoaDetalhe, ator: AtorDetalhe, vigente: DecisaoRegistrada | None
) -> dict:
    """Se o ator pode registrar agora e o quê; ``escrita`` do contrato v1.

    O estado da pessoa vem antes da autoridade, como na tela: numa pessoa
    arquivada, vincular o usuário não abriria o registro.
    """
    motivo = None
    if pessoa.arquivada:
        motivo = "pessoa_arquivada"
    elif pessoa.csim:
        motivo = "pessoa_csim"
    elif ator.pessoa_id is None:
        motivo = "sem_vinculo_pessoa"
    elif ator.pessoa_id == pessoa.id:
        motivo = "autoavaliacao"
    elif ator.autor_de_solicitacao:
        motivo = "autor_de_solicitacao_pendente"
    if motivo is not None:
        return {"estado": "fechada", "motivo": motivo, "opcoes": []}

    opcoes = ["nao_apto"]
    if pessoa.apto_lider:
        nao_apto_vigente = vigente is not None and vigente.decisao == "nao_apto"
        opcoes.append(
            "retificar_para_confirmacao" if nao_apto_vigente else "reconhecer_legado"
        )
    return {"estado": "habilitada", "motivo": None, "opcoes": opcoes}


def opcao_pedida(
    decisao: str,
    origem: str,
    retifica_avaliacao_id: UUID | None,
    vigente: DecisaoRegistrada | None,
) -> str | None:
    """A opção de ``escrita`` a que um pedido corresponde; ``None`` se a nenhuma.

    [C2] Depois de um "não apto", confirmar só vale como correção ligada a ele.
    """
    if (decisao, origem) == ("nao_apto", "avaliacao"):
        return "nao_apto"
    if (decisao, origem) != ("apto", "legado"):
        return None
    if vigente is None or vigente.decisao != "nao_apto":
        return "reconhecer_legado"
    return "retificar_para_confirmacao" if retifica_avaliacao_id == vigente.id else None


def projetar_decisao(registro: DecisaoRegistrada) -> dict:
    """Uma decisão no formato do contrato v1; registro incompatível é ``ValueError``."""
    if (
        not isinstance(registro, DecisaoRegistrada)
        or not isinstance(registro.id, UUID)
        or type(registro.ordem) is not int
        or not 1 <= registro.ordem <= MAX_ORDEM
        or not isinstance(registro.motivo, str)
        or not 1 <= len(registro.motivo) <= MAX_MOTIVO
        or registro.motivo != registro.motivo.strip(MOTIVO_ESPACOS)
        or not isinstance(registro.autor_id, UUID)
        or (
            registro.autor_nome is not None
            and not isinstance(registro.autor_nome, str)
        )
        or not isinstance(registro.criada_em, datetime)
        or registro.criada_em.utcoffset() is None
        or registro.versao_regras != VERSAO_REGRAS
        or (
            registro.retifica_avaliacao_id is not None
            and not isinstance(registro.retifica_avaliacao_id, UUID)
        )
    ):
        raise ValueError("Registro de decisão incompatível com o contrato v1")

    par = (registro.decisao, registro.origem)
    if par == ("nao_apto", "avaliacao"):
        tipo = "nao_apto_no_momento"
    elif par == ("apto", "legado"):
        tipo = "confirma_indicacao_administrativa"
    else:
        raise ValueError("Tipo de decisão incompatível com o contrato v1")

    return {
        "id": str(registro.id),
        "ordem": registro.ordem,
        "decisao": registro.decisao,
        "origem": registro.origem,
        "motivo": registro.motivo,
        "tipo": tipo,
        "autor": {"id": str(registro.autor_id), "nome": registro.autor_nome},
        "criada_em": registro.criada_em.isoformat(),
        "versao_regras": registro.versao_regras,
        "retifica_avaliacao_id": (
            str(registro.retifica_avaliacao_id)
            if registro.retifica_avaliacao_id is not None
            else None
        ),
    }


def montar_detalhe(
    pessoa: PessoaDetalhe,
    decisoes: Sequence[DecisaoRegistrada],
    ator: AtorDetalhe,
) -> dict:
    """Monta o contrato v1 para quem está consultando, sem recalcular decisões."""
    if (
        not isinstance(pessoa, PessoaDetalhe)
        or not isinstance(pessoa.id, UUID)
        or not isinstance(pessoa.nome, str)
        or any(
            type(campo) is not bool
            for campo in (pessoa.arquivada, pessoa.csim, pessoa.apto_lider)
        )
    ):
        raise ValueError("Pessoa incompatível com o contrato v1")
    if (
        not isinstance(ator, AtorDetalhe)
        or not (ator.pessoa_id is None or isinstance(ator.pessoa_id, UUID))
        or type(ator.autor_de_solicitacao) is not bool
    ):
        raise ValueError("Ator incompatível com o contrato v1")
    if not isinstance(decisoes, Sequence) or isinstance(
        decisoes, (str, bytes, bytearray)
    ):
        raise ValueError("Histórico de decisões não fornecido")

    rows = [projetar_decisao(registro) for registro in decisoes]
    ordens = {row["id"]: row["ordem"] for row in rows}
    if len(ordens) != len(rows) or len(set(ordens.values())) != len(rows):
        raise ValueError("Histórico de decisões contém registros duplicados")
    for row in rows:
        anterior = row["retifica_avaliacao_id"]
        if anterior is not None and (
            anterior not in ordens or ordens[anterior] >= row["ordem"]
        ):
            raise ValueError("Retificação sem decisão anterior no histórico")

    rows.sort(key=lambda row: row["ordem"], reverse=True)
    vigente = (
        {
            chave: rows[0][chave]
            for chave in ("id", "decisao", "origem", "tipo", "criada_em")
        }
        if rows
        else None
    )
    return {
        "contrato": CONTRATO,
        "pessoa": {
            "id": str(pessoa.id),
            "nome": pessoa.nome,
            "arquivada": pessoa.arquivada,
            "csim": pessoa.csim,
        },
        "regras": {"versao": VERSAO_REGRAS, "status": "criterios_indisponiveis"},
        "criterios": [
            {"criterio": criterio, "estado": "nao_informada"}
            for criterio in ("uv", "cd", "reencontro")
        ],
        "indicacao_administrativa": {
            "apto_lider": pessoa.apto_lider,
            "prova_formacao": False,
            "quem_altera": "admin",
        },
        "efeito_operacional": "nenhum",
        "decisoes": rows,
        "decisao_vigente": vigente,
        "escrita": avaliar_escrita(pessoa, ator, decisao_vigente(decisoes)),
    }
