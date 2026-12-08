"""Contrato funcional CAP58c E4: dados fictícios, sem I/O."""
import unittest
from dataclasses import replace
from datetime import datetime, timezone
from uuid import UUID

from app.domain.enviar_detalhe import (
    DecisaoRegistrada,
    PessoaDetalhe,
    montar_detalhe,
)

PESSOA = PessoaDetalhe(
    id=UUID(int=1), nome="Pessoa fictícia", arquivada=False,
    csim=False, apto_lider=False,
)
VERSAO = "enviar-sem-criterios-v0"


def registro(ordem=1, **alteracoes):
    dados = DecisaoRegistrada(
        id=UUID(int=ordem + 10),
        ordem=ordem,
        decisao="nao_apto",
        origem="avaliacao",
        motivo="Registro fictício",
        autor_id=UUID(int=2),
        autor_nome=None,
        criada_em=datetime(2026, 1, 1, tzinfo=timezone.utc),
        versao_regras=VERSAO,
        retifica_avaliacao_id=None,
    )
    return replace(dados, **alteracoes)


class DetalheTest(unittest.TestCase):
    def test_historico_vazio_nao_e_decisao_ou_formacao(self):
        for indicacao in (False, True):
            with self.subTest(indicacao=indicacao):
                detalhe = montar_detalhe(replace(PESSOA, apto_lider=indicacao), [])
                self.assertEqual(detalhe, {
                    "contrato": "enviar-detalhe-v1",
                    "pessoa": {
                        "id": str(PESSOA.id), "nome": "Pessoa fictícia",
                        "arquivada": False, "csim": False,
                    },
                    "regras": {
                        "versao": VERSAO, "status": "criterios_indisponiveis",
                    },
                    "criterios": [
                        {"criterio": c, "estado": "nao_informada"}
                        for c in ("uv", "cd", "reencontro")
                    ],
                    "indicacao_administrativa": {
                        "apto_lider": indicacao, "prova_formacao": False,
                        "quem_altera": "admin",
                    },
                    "efeito_operacional": "nenhum",
                    "decisoes": [],
                    "decisao_vigente": None,
                    "escrita": {
                        "estado": "fechada", "motivo": "capacidade_desligada",
                        "opcoes": [],
                    },
                })

    def test_ordem_do_servidor_define_vigente_e_preserva_retificacao(self):
        anterior = registro(
            8, criada_em=datetime(2026, 2, 1, tzinfo=timezone.utc)
        )
        atual = registro(
            9, decisao="apto", origem="legado",
            retifica_avaliacao_id=anterior.id,
            autor_nome="Autor fictício",
        )
        entradas = [anterior, atual]
        detalhe = montar_detalhe(PESSOA, entradas)
        self.assertEqual([d["ordem"] for d in detalhe["decisoes"]], [9, 8])
        self.assertEqual(detalhe["decisoes"][0], {
            "id": str(atual.id), "ordem": 9, "decisao": "apto",
            "origem": "legado", "motivo": atual.motivo,
            "tipo": "confirma_indicacao_administrativa",
            "autor": {"id": str(atual.autor_id), "nome": "Autor fictício"},
            "criada_em": atual.criada_em.isoformat(),
            "versao_regras": VERSAO,
            "retifica_avaliacao_id": str(anterior.id),
        })
        self.assertEqual(detalhe["decisoes"][1]["tipo"], "nao_apto_no_momento")
        self.assertEqual(detalhe["decisoes"][1]["autor"]["nome"], None)
        self.assertEqual(detalhe["decisao_vigente"], {
            k: detalhe["decisoes"][0][k]
            for k in ("id", "decisao", "origem", "tipo", "criada_em")
        })
        self.assertFalse(detalhe["indicacao_administrativa"]["apto_lider"])
        self.assertEqual(entradas, [anterior, atual])
        self.assertEqual(detalhe["escrita"]["opcoes"], [])

    def test_pessoa_arquivada_ou_csim_mantem_historico_sem_formulario(self):
        for pessoa, motivo in (
            (replace(PESSOA, arquivada=True), "pessoa_arquivada"),
            (replace(PESSOA, csim=True), "pessoa_csim"),
        ):
            with self.subTest(motivo=motivo):
                detalhe = montar_detalhe(pessoa, [registro()])
                self.assertEqual(len(detalhe["decisoes"]), 1)
                self.assertEqual(detalhe["escrita"], {
                    "estado": "fechada", "motivo": motivo, "opcoes": [],
                })

    def test_par_decisao_origem_deve_ser_um_dos_dois_aprovados(self):
        for decisao, origem in (
            ("apto", "avaliacao"), ("nao_apto", "legado"), ("apto", "csim"),
            ("indefinida", "avaliacao"),
        ):
            with self.subTest(decisao=decisao, origem=origem):
                with self.assertRaises(ValueError):
                    montar_detalhe(PESSOA, [registro(decisao=decisao, origem=origem)])

    def test_ordem_ambigua_ou_identidade_duplicada_nao_gera_resposta(self):
        primeiro = registro()
        for segundo in (
            replace(registro(2), ordem=primeiro.ordem),
            replace(registro(2), id=primeiro.id),
        ):
            with self.subTest(segundo=segundo.ordem):
                with self.assertRaises(ValueError):
                    montar_detalhe(PESSOA, [primeiro, segundo])

    def test_ordem_deve_ser_inteiro_positivo_representavel_no_frontend(self):
        for ordem in (False, 0, -1, 1.5, 2**53):
            with self.subTest(ordem=ordem):
                with self.assertRaises(ValueError):
                    montar_detalhe(PESSOA, [replace(registro(), ordem=ordem)])

    def test_retificacao_exige_registro_anterior_na_lista_completa(self):
        primeiro = registro()
        historicos_invalidos = (
            [replace(primeiro, retifica_avaliacao_id=primeiro.id)],
            [registro(2, retifica_avaliacao_id=UUID(int=999))],
            [replace(primeiro, retifica_avaliacao_id=registro(2).id), registro(2)],
        )
        for entradas in historicos_invalidos:
            with self.subTest(quantidade=len(entradas)):
                with self.assertRaises(ValueError):
                    montar_detalhe(PESSOA, entradas)

    def test_historico_nao_fornecido_nao_vira_lista_vazia(self):
        for historico in (None, "", [None]):
            with self.subTest(historico=historico):
                with self.assertRaises(ValueError):
                    montar_detalhe(PESSOA, historico)

    def test_registro_malformado_nao_e_convertido_em_decisao(self):
        for invalido in (
            replace(registro(), motivo=" "),
            replace(registro(), motivo="x" * 301),
            replace(registro(), criada_em=datetime(2026, 1, 1)),
            replace(registro(), versao_regras="versao-incompativel"),
            replace(registro(), autor_nome=1),
        ):
            with self.subTest(ordem=invalido.ordem):
                with self.assertRaises(ValueError):
                    montar_detalhe(PESSOA, [invalido])

    def test_motivo_persistido_deve_estar_canonico_sem_espaco_nas_bordas(self):
        for espaco in (" ", "\t", "\n", "\r", "\u00a0", "\u2003",
                       "\u2028", "\u0085", "\x1c", "\ufeff"):
            for motivo in (espaco, espaco + "Registro", "Registro" + espaco):
                with self.subTest(espaco=repr(espaco), motivo=repr(motivo)):
                    with self.assertRaises(ValueError):
                        montar_detalhe(PESSOA, [registro(motivo=motivo)])

    def test_motivo_canonico_preserva_conteudo_e_limite(self):
        for motivo in ("x", "Registro fictício\nsegunda linha", "á" * 300):
            with self.subTest(tamanho=len(motivo)):
                detalhe = montar_detalhe(PESSOA, [registro(motivo=motivo)])
                self.assertEqual(detalhe["decisoes"][0]["motivo"], motivo)

    def test_confirmacao_inicial_e_indicacao_atual_seguem_independentes(self):
        confirmacao = registro(decisao="apto", origem="legado")
        detalhe = montar_detalhe(PESSOA, [confirmacao])
        self.assertEqual(detalhe["decisao_vigente"]["tipo"],
                         "confirma_indicacao_administrativa")
        negativo = montar_detalhe(replace(PESSOA, apto_lider=True), [registro()])
        self.assertTrue(negativo["indicacao_administrativa"]["apto_lider"])
        self.assertEqual(negativo["decisao_vigente"]["tipo"], "nao_apto_no_momento")

    def test_limite_de_ordem_valido_e_motivo_de_arquivo(self):
        pessoa = replace(PESSOA, arquivada=True, csim=True)
        detalhe = montar_detalhe(pessoa, [registro(2**53 - 1)])
        self.assertEqual(detalhe["decisoes"][0]["ordem"], 2**53 - 1)
        self.assertEqual(detalhe["escrita"]["motivo"], "pessoa_arquivada")
        self.assertEqual(detalhe["escrita"]["opcoes"], [])

    def test_pessoa_invalida_nao_e_corrigida_implicitamente(self):
        with self.assertRaises(ValueError):
            montar_detalhe(replace(PESSOA, apto_lider="false"), [])

    def test_detalhes_nao_compartilham_listas_mutaveis(self):
        primeiro = montar_detalhe(PESSOA, [registro()])
        primeiro["criterios"].clear()
        primeiro["escrita"]["opcoes"].append("nao_apto")
        segundo = montar_detalhe(PESSOA, [registro()])
        self.assertEqual(len(segundo["criterios"]), 3)
        self.assertEqual(segundo["escrita"]["opcoes"], [])


if __name__ == "__main__":
    unittest.main()
