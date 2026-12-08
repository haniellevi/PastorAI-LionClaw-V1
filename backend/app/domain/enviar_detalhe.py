"""Projeção funcional do detalhe de Enviar (CAP58c E4).

Sem I/O, persistência, autorização ou rotas. O futuro serviço deve fornecer
a pessoa, o conjunto completo de decisões persistidas e os autores já
resolvidos; este módulo não comprova a origem dos dados. Uma consulta que
falhou ou um histórico não carregado não pode virar uma lista vazia.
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
# União explícita dos espaços reconhecidos pelo trim da UI e pelo strip do Python,
# também usada pela migration E3. O leitor rejeita motivo não canônico; não o reescreve.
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


def _projetar(registro: DecisaoRegistrada) -> dict:
    if (
        not isinstance(registro, DecisaoRegistrada)
        or not isinstance(registro.id, UUID)
        or type(registro.ordem) is not int
        or not 1 <= registro.ordem <= MAX_ORDEM
        or not isinstance(registro.motivo, str)
        or not 1 <= len(registro.motivo) <= 300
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
) -> dict:
    """Monta o contrato v1 estritamente de leitura, sem recalcular decisões."""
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
    if not isinstance(decisoes, Sequence) or isinstance(
        decisoes, (str, bytes, bytearray)
    ):
        raise ValueError("Histórico de decisões não fornecido")

    rows = [_projetar(registro) for registro in decisoes]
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
    motivo = "capacidade_desligada"
    if pessoa.arquivada:
        motivo = "pessoa_arquivada"
    elif pessoa.csim:
        motivo = "pessoa_csim"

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
        "escrita": {"estado": "fechada", "motivo": motivo, "opcoes": []},
    }
