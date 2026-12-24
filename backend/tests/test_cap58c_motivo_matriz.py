"""Matriz do motivo de CAP58c: 30 espaços canônicos e limites. Offline, sem I/O.

A mesma matriz é executada contra o CHECK real no PostgreSQL 17 por
``test_cap58c_persistencia_pg17.py``. Aqui só o lado Python é provado.

A lista de espaços é escrita à mão, de propósito: ela é a expectativa
independente, e não a constante do módulo sob teste.

NUL (U+0000) fica fora da matriz: o PostgreSQL não o armazena em ``text``, então
o leitor nunca o recebe do banco. Quem o recusa na entrada é ``motivo_canonico``
(``test_cap58c_e5_regra_escrita``).
"""
import unittest
from datetime import datetime, timezone
from uuid import UUID

from app.domain.enviar_detalhe import (
    AtorDetalhe,
    DecisaoRegistrada,
    PessoaDetalhe,
    montar_detalhe,
)

ESPACOS_CANONICOS = (
    0x0009, 0x000A, 0x000B, 0x000C, 0x000D, 0x001C, 0x001D, 0x001E, 0x001F,
    0x0020, 0x0085, 0x00A0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004,
    0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200A, 0x2028, 0x2029, 0x202F,
    0x205F, 0x3000, 0xFEFF,
)
# Parecem espaço, mas não estão no conjunto: valem como conteúdo.
FORA_DO_CONJUNTO = (0x180E, 0x200B, 0x2060)


def casos_de_motivo():
    """(rótulo, motivo, aceito). Nenhum caso é reescrito antes de validar."""
    for cp in ESPACOS_CANONICOS:
        c, u = chr(cp), f"U+{cp:04X}"
        yield f"{u} no início", c + "a", False
        yield f"{u} no fim", "a" + c, False
        yield f"{u} sozinho", c, False
        yield f"{u} no meio", "a" + c + "b", True
    for cp in FORA_DO_CONJUNTO:
        c, u = chr(cp), f"U+{cp:04X}"
        yield f"{u} no início", c + "a", True
        yield f"{u} no fim", "a" + c, True
        yield f"{u} sozinho", c, True
    # Limites contam pontos de código, não bytes nem unidades UTF-16.
    yield "vazio", "", False
    yield "1 caractere", "x", True
    yield "300 ascii", "x" * 300, True
    yield "301 ascii", "x" * 301, False
    yield "300 com 2 bytes", "á" * 300, True
    yield "301 com 2 bytes", "á" * 301, False
    yield "300 com 4 bytes", "\U0001F600" * 300, True
    yield "301 com 4 bytes", "\U0001F600" * 301, False
    yield "300 com acento combinante", "é" * 150, True
    yield "302 com acento combinante", "é" * 151, False
    yield "300 com miolo de espaços", "a" + " " * 298 + "b", True
    yield "301 com miolo de espaços", "a" + " " * 299 + "b", False
    yield "300 úteis e um espaço sobrando", "x" * 300 + " ", False


class MatrizDoMotivoNoLeitorTest(unittest.TestCase):
    def test_conjunto_tem_30_variantes_distintas(self):
        self.assertEqual(len(set(ESPACOS_CANONICOS)), 30)
        self.assertEqual(len(ESPACOS_CANONICOS), 30)
        self.assertFalse(set(ESPACOS_CANONICOS) & set(FORA_DO_CONJUNTO))

    def test_leitor_aceita_ou_recusa_sem_reescrever(self):
        pessoa = PessoaDetalhe(
            id=UUID(int=1), nome="Pessoa fictícia", arquivada=False,
            csim=False, apto_lider=False,
        )
        ator = AtorDetalhe(pessoa_id=None, autor_de_solicitacao=False)
        for rotulo, motivo, aceito in casos_de_motivo():
            with self.subTest(rotulo):
                registro = DecisaoRegistrada(
                    id=UUID(int=10), ordem=1, decisao="nao_apto",
                    origem="avaliacao", motivo=motivo, autor_id=UUID(int=2),
                    autor_nome=None,
                    criada_em=datetime(2026, 1, 1, tzinfo=timezone.utc),
                    versao_regras="enviar-sem-criterios-v0",
                    retifica_avaliacao_id=None,
                )
                if aceito:
                    detalhe = montar_detalhe(pessoa, [registro], ator)
                    self.assertEqual(detalhe["decisoes"][0]["motivo"], motivo)
                else:
                    with self.assertRaises(ValueError):
                        montar_detalhe(pessoa, [registro], ator)


if __name__ == "__main__":
    unittest.main()
