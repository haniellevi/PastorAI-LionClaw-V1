"""Provas locais offline de visibilidade na consulta autorizada de Conhecimento.

Sem DDL, sem PostgreSQL externo e sem serviços reais: usa um repositório em
memória com duas igrejas fictícias que valida o SQL emitido (tenant, estado
publicada, vigência, audiência, CTE materializada e ausência de locks) e avalia
as regras com os parâmetros realmente enviados por ``services.conhecimento``.

A execução de RLS real no banco continua sendo responsabilidade da suíte
``rls_integration`` (PostgreSQL 17 descartável).
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import re
from types import SimpleNamespace
import unicodedata
from unittest.mock import Mock
from uuid import UUID, uuid4

from fastapi import HTTPException
import pytest

from app.domain.conhecimento import PUBLICO_VISITANTE, TIPOS_PESSOA_MEMBRO
from app.services import conhecimento as service


def _sem_acento(texto: str) -> str:
    return re.sub(r"[\u0300-\u036f]", "", unicodedata.normalize("NFKD", texto)).lower()


def _casa_todos_termos(texto: str, termos_pg: list[str]) -> bool:
    normalizado = _sem_acento(texto)
    for termo_pg in termos_pg:
        assert termo_pg.startswith(r"\m"), f"termo inesperado: {termo_pg}"
        padrao = r"\b" + termo_pg[2:]
        if re.search(padrao, normalizado, re.IGNORECASE) is None:
            return False
    return True


class RepositorioConhecimentoFicticio:
    """Simulador relacional em memória de duas igrejas fictícias para Conhecimento."""

    def __init__(self) -> None:
        self.igreja_a = uuid4()
        self.igreja_b = uuid4()
        self.pessoas: dict[UUID, dict] = {}
        self.contas: dict[UUID, dict] = {}
        self.papeis: dict[UUID, set[str]] = {}
        self.responsabilidades: list[dict] = []
        self.documentos: dict[UUID, dict] = {}
        self.versoes: dict[UUID, dict] = {}
        self.consultas: list[tuple[str, dict]] = []
        self._relogio = datetime(2026, 12, 26, 10, 0, tzinfo=timezone.utc)

    def _agora(self) -> datetime:
        self._relogio += timedelta(seconds=1)
        return self._relogio

    def pessoa(
        self,
        igreja_id: UUID,
        *,
        tipo: str = "visitante",
        arquivada: bool = False,
        sem_interesse: bool = False,
    ) -> UUID:
        pid = uuid4()
        self.pessoas[pid] = dict(
            id=pid,
            igreja_id=igreja_id,
            tipo=tipo,
            arquivada_em=self._agora() if arquivada else None,
            sem_interesse=sem_interesse,
        )
        return pid

    def conta(
        self,
        igreja_id: UUID,
        *roles: str,
        pessoa_id: UUID | None = None,
        status: str | None = "ativo",
        clerk_user_id: str | None = "clerk_ficticio",
    ) -> UUID:
        uid = uuid4()
        self.contas[uid] = dict(
            id=uid,
            igreja_id=igreja_id,
            pessoa_id=pessoa_id,
            status=status,
            clerk_user_id=clerk_user_id,
        )
        self.papeis[uid] = set(roles)
        return uid

    def responsavel_conhecimento(self, igreja_id: UUID, pessoa_id: UUID) -> None:
        self.responsabilidades.append(dict(igreja_id=igreja_id, pessoa_id=pessoa_id))

    def documento(
        self,
        igreja_id: UUID,
        *,
        titulo: str,
        conteudo: str,
        estado: str = "publicada",
        publicos: tuple[str, ...] = (PUBLICO_VISITANTE,),
        assunto: str = "Tema fictício",
        vigente: bool | None = None,
        autor_id: UUID | None = None,
    ) -> tuple[UUID, UUID]:
        did, vid = uuid4(), uuid4()
        eh_vigente = (estado == "publicada") if vigente is None else vigente
        self.documentos[did] = dict(
            id=did,
            igreja_id=igreja_id,
            titulo=titulo,
            assunto=assunto,
            vigente_id=vid if eh_vigente else None,
            rascunho_id=vid if estado in {"rascunho", "em_revisao"} else None,
        )
        self.versoes[vid] = dict(
            id=vid,
            igreja_id=igreja_id,
            documento_id=did,
            conteudo=conteudo,
            estado=estado,
            publicos=sorted(publicos),
            autor_id=autor_id or uuid4(),
            aprovador_id=uuid4(),
            revisada_por=uuid4(),
            origem="Origem interna fictícia",
            hash="0" * 64,
            publicada_em=self._agora() if estado == "publicada" else None,
        )
        return did, vid

    def nova_versao(
        self,
        did: UUID,
        *,
        conteudo: str,
        estado: str,
        publicos: tuple[str, ...],
        substituir_vigente: bool = False,
        autor_id: UUID | None = None,
    ) -> UUID:
        doc = self.documentos[did]
        vid = uuid4()
        if substituir_vigente and doc["vigente_id"] is not None:
            self.versoes[doc["vigente_id"]]["estado"] = "substituida"
            doc["vigente_id"] = vid if estado == "publicada" else None
        elif estado == "publicada":
            doc["vigente_id"] = vid
        if estado in {"rascunho", "em_revisao"}:
            doc["rascunho_id"] = vid
        self.versoes[vid] = dict(
            id=vid,
            igreja_id=doc["igreja_id"],
            documento_id=did,
            conteudo=conteudo,
            estado=estado,
            publicos=sorted(publicos),
            autor_id=autor_id or uuid4(),
            aprovador_id=uuid4(),
            revisada_por=uuid4(),
            origem="Origem interna fictícia",
            hash="1" * 64,
            publicada_em=self._agora() if estado == "publicada" else None,
        )
        return vid

    def current_user(self, uid: UUID, *, roles_claim: tuple[str, ...] = ("admin",)):
        conta = self.contas[uid]
        return SimpleNamespace(
            igreja_id=str(conta["igreja_id"]),
            app_user_id=str(uid),
            roles=frozenset(roles_claim),
        )

    def rows(self, db, sql: str, **params) -> list[dict]:
        sql_norm = " ".join(sql.split())
        assert "for share" not in sql_norm.lower()
        assert "for update" not in sql_norm.lower()
        assert "igreja_id=:t" in sql_norm
        self.consultas.append((sql_norm, dict(params)))

        if "from app_users u join pessoas p" in sql_norm and "p.tipo::text=any(:tipos)" in sql_norm:
            conta = self.contas.get(params["u"])
            if conta is None or conta["igreja_id"] != params["t"]:
                return []
            pessoa = self.pessoas.get(conta["pessoa_id"])
            if (
                pessoa is None
                or pessoa["igreja_id"] != params["t"]
                or pessoa["tipo"] not in params["tipos"]
                or pessoa["arquivada_em"] is not None
                or pessoa["sem_interesse"] is not False
            ):
                return []
            return [dict(id=pessoa["id"])]

        if "from app_users u join pessoas p" in sql_norm and "p.id=:p" in sql_norm:
            pessoa = self.pessoas.get(params["p"])
            if pessoa is None or pessoa["igreja_id"] != params["t"] or pessoa["arquivada_em"] is not None:
                return []
            return [
                dict(id=u["id"], status=u["status"])
                for u in self.contas.values()
                if u["igreja_id"] == params["t"] and u["pessoa_id"] == params["p"]
            ]

        if "from app_users u" in sql_norm and "u.id=:u" in sql_norm:
            conta = self.contas.get(params["u"])
            if conta is None or conta["igreja_id"] != params["t"] or conta["status"] != "ativo":
                return []
            return [dict(id=conta["id"])]

        if "from user_roles" in sql_norm:
            conta = self.contas.get(params["u"])
            if conta is None or conta["igreja_id"] != params["t"]:
                return []
            return [dict(papel=p) for p in sorted(self.papeis.get(params["u"], set()))]

        if "from responsabilidades_setor" in sql_norm:
            return [
                dict(pessoa_id=r["pessoa_id"])
                for r in self.responsabilidades
                if r["igreja_id"] == params["t"]
            ]

        if "autorizadas as materialized" in sql_norm:
            assert "d.igreja_id=v.igreja_id and d.id=v.documento_id" in sql_norm
            assert "v.igreja_id=:t and v.estado='publicada' and d.vigente_id=v.id" in sql_norm
            assert "limit :limite" in sql_norm
            audiences = set(params["audiences"])
            if "p" in params:
                for condicao in (
                    "p.igreja_id=:t and p.id=:p",
                    "p.arquivada_em is null and p.sem_interesse is false",
                    "u.igreja_id=p.igreja_id and u.pessoa_id=p.id",
                    "u.status='ativo' and u.clerk_user_id is not null",
                    "count(*) over () as total",
                    "tipo::text=any(cast(:tipos as text[]))",
                    "r.igreja_id=u.igreja_id and r.user_id=u.id",
                    "u.total=1 and concat('papel:',r.papel)=any(v.publicos)",
                ):
                    assert condicao in sql_norm
                assert audiences == {PUBLICO_VISITANTE}
                pessoa = self.pessoas.get(params["p"])
                if (
                    pessoa is not None
                    and pessoa["igreja_id"] == params["t"]
                    and pessoa["arquivada_em"] is None
                    and pessoa["sem_interesse"] is False
                ):
                    if pessoa["tipo"] in params["tipos"]:
                        audiences.add("membros")
                    contas = [
                        u for u in self.contas.values()
                        if u["igreja_id"] == params["t"]
                        and u["pessoa_id"] == pessoa["id"]
                        and u["status"] == "ativo"
                        and u["clerk_user_id"] is not None
                    ]
                    if len(contas) == 1:
                        audiences.update(f"papel:{papel}" for papel in self.papeis[contas[0]["id"]])
            else:
                assert service.LEITURA_PUBLICADA_SQL in sql
            autorizadas = []
            for v in self.versoes.values():
                doc = self.documentos[v["documento_id"]]
                if v["igreja_id"] != params["t"] or doc["igreja_id"] != v["igreja_id"]:
                    continue
                if v["estado"] != "publicada" or doc["vigente_id"] != v["id"]:
                    continue
                if not (
                    params["admin"]
                    or params["revisor"]
                    or bool(set(v["publicos"]) & audiences)
                ):
                    continue
                autorizadas.append(
                    dict(
                        id=v["id"],
                        conteudo=v["conteudo"],
                        publicada_em=v["publicada_em"],
                        titulo=doc["titulo"],
                        assunto=doc["assunto"],
                    )
                )
            filtradas = [
                a
                for a in autorizadas
                if _casa_todos_termos(
                    f"{a['titulo']} {a['assunto']} {a['conteudo']}",
                    params["termos"],
                )
            ]
            filtradas.sort(
                key=lambda a: (
                    not _casa_todos_termos(a["titulo"], params["termos"]),
                    -(a["publicada_em"].timestamp() if a["publicada_em"] else 0.0),
                    str(a["id"]),
                )
            )
            return [
                dict(id=a["id"], titulo=a["titulo"], conteudo=a["conteudo"])
                for a in filtradas[: params["limite"]]
            ]

        raise AssertionError(f"Consulta SQL inesperada no simulador: {sql_norm}")


@pytest.fixture()
def repo(monkeypatch) -> RepositorioConhecimentoFicticio:
    r = RepositorioConhecimentoFicticio()
    monkeypatch.setattr(service, "rows", r.rows)
    return r


def _cenario_documentos(repo: RepositorioConhecimentoFicticio) -> dict[str, UUID]:
    """Cria documentos fictícios em todos os estados, públicos e duas igrejas."""
    a, b = repo.igreja_a, repo.igreja_b
    _, pub_visitante = repo.documento(
        a,
        titulo="Guia fictício do visitante",
        conteudo="Protocolo fictício aberto a visitantes sobre acolhimento.",
        publicos=(PUBLICO_VISITANTE,),
    )
    _, pub_membros = repo.documento(
        a,
        titulo="Manual fictício de membros",
        conteudo="Protocolo fictício interno exclusivo para membros ativos.",
        publicos=("membros",),
    )
    _, pub_celula = repo.documento(
        a,
        titulo="Roteiro fictício de célula",
        conteudo="Protocolo fictício restrito ao papel de líder de célula.",
        publicos=("papel:lider_celula",),
    )
    _, pub_pastor = repo.documento(
        a,
        titulo="Diretriz fictícia pastoral",
        conteudo="Protocolo fictício restrito ao papel de pastor.",
        publicos=("papel:pastor",),
    )
    _, pub_admin = repo.documento(
        a,
        titulo="Norma fictícia administrativa",
        conteudo="Protocolo fictício restrito ao papel de administrador.",
        publicos=("papel:admin",),
    )
    _, pub_operador = repo.documento(
        a,
        titulo="Fluxo fictício do operador",
        conteudo="Protocolo fictício restrito ao papel de operador.",
        publicos=("papel:operador",),
    )
    # Versão anterior substituída e rascunho posterior de um mesmo documento publicado.
    did_troca, v_anterior = repo.documento(
        a,
        titulo="Regulamento fictício atualizado",
        conteudo="Protocolo fictício antigo que foi substituído.",
        publicos=(PUBLICO_VISITANTE,),
    )
    v_vigente = repo.nova_versao(
        did_troca,
        conteudo="Regra nova sem a palavra antiga, apenas texto atual.",
        estado="publicada",
        publicos=(PUBLICO_VISITANTE,),
        substituir_vigente=True,
    )
    v_rascunho_novo = repo.nova_versao(
        did_troca,
        conteudo="Protocolo fictício em rascunho ainda não aprovado.",
        estado="rascunho",
        publicos=(PUBLICO_VISITANTE,),
    )
    _, v_rascunho = repo.documento(
        a,
        titulo="Rascunho fictício",
        conteudo="Protocolo fictício em rascunho puro.",
        estado="rascunho",
        publicos=(PUBLICO_VISITANTE,),
    )
    _, v_revisao = repo.documento(
        a,
        titulo="Revisão fictícia",
        conteudo="Protocolo fictício em revisão editorial.",
        estado="em_revisao",
        publicos=(PUBLICO_VISITANTE,),
    )
    _, v_revogada = repo.documento(
        a,
        titulo="Norma fictícia revogada",
        conteudo="Protocolo fictício retirado do ar.",
        estado="revogada",
        publicos=(PUBLICO_VISITANTE,),
    )
    # Caso defensivo: marcada como publicada mas não apontada por vigente_id.
    _, v_nao_vigente = repo.documento(
        a,
        titulo="Versão órfã fictícia",
        conteudo="Protocolo fictício publicado fora de vigência.",
        estado="publicada",
        publicos=(PUBLICO_VISITANTE,),
        vigente=False,
    )
    # Igreja B: documento público institucional que jamais pode vazar para Igreja A.
    _, pub_igreja_b = repo.documento(
        b,
        titulo="Guia fictício da Igreja B",
        conteudo="Protocolo fictício exclusivo da outra igreja.",
        publicos=(PUBLICO_VISITANTE,),
    )
    return dict(
        pub_visitante=pub_visitante,
        pub_membros=pub_membros,
        pub_celula=pub_celula,
        pub_pastor=pub_pastor,
        pub_admin=pub_admin,
        pub_operador=pub_operador,
        v_anterior=v_anterior,
        v_vigente=v_vigente,
        v_rascunho_novo=v_rascunho_novo,
        v_rascunho=v_rascunho,
        v_revisao=v_revisao,
        v_revogada=v_revogada,
        v_nao_vigente=v_nao_vigente,
        pub_igreja_b=pub_igreja_b,
    )


def _ids(resultados: list[dict]) -> set[UUID]:
    return {item["versao_id"] for item in resultados}


# --------------------------------------------------------------------------
# 1. Acesso mínimo quando identidade não confirmada (WhatsApp / canal externo)
# --------------------------------------------------------------------------
def test_identidade_nao_confirmada_recebe_apenas_acesso_minimo(repo):
    docs = _cenario_documentos(repo)
    # Mesmo sendo pastor/admin ativo na Igreja A e responsável pelo setor:
    pid = repo.pessoa(repo.igreja_a, tipo="pastor")
    repo.conta(repo.igreja_a, "admin", "pastor", "lider_celula", pessoa_id=pid)
    repo.responsavel_conhecimento(repo.igreja_a, pid)

    interlocutor = service.InterlocutorCanal(
        igreja_id=repo.igreja_a,
        pessoa_id=pid,
        identidade_confirmada=False,
    )
    ctx = service.contexto_consulta_publicada(Mock(), interlocutor)
    assert ctx == dict(
        t=repo.igreja_a,
        uid=None,
        admin=False,
        revisor=False,
        audiences=[PUBLICO_VISITANTE],
    )
    assert repo.consultas == []  # não consulta pessoas/app_users/user_roles

    achados = service.consultar_publicado(Mock(), interlocutor, "protocolo ficticio")
    assert _ids(achados) == {docs["pub_visitante"]}


def test_identidade_confirmada_sem_pessoa_id_cai_para_acesso_minimo(repo):
    docs = _cenario_documentos(repo)
    interlocutor = service.InterlocutorCanal(
        igreja_id=repo.igreja_a,
        pessoa_id=None,
        identidade_confirmada=True,
    )
    achados = service.consultar_publicado(Mock(), interlocutor, "protocolo")
    assert _ids(achados) == {docs["pub_visitante"]}
    assert len(repo.consultas) == 1  # apenas a consulta de documentos publicados


def test_visitante_ve_apenas_publicado_institucional_da_propria_igreja(repo):
    docs = _cenario_documentos(repo)
    visitante_a = service.Visitante(repo.igreja_a)
    visitante_b = service.Visitante(repo.igreja_b)

    assert _ids(service.consultar_publicado(Mock(), visitante_a, "protocolo")) == {
        docs["pub_visitante"]
    }
    assert _ids(service.consultar_publicado(Mock(), visitante_b, "protocolo")) == {
        docs["pub_igreja_b"]
    }


# --------------------------------------------------------------------------
# 2. Nunca expor rascunho, revisão, versão anterior, revogada ou não vigente
# --------------------------------------------------------------------------
@pytest.mark.parametrize(
    "palavra_oculta",
    ["substituído", "rascunho", "revisão", "retirado", "órfã"],
)
def test_nunca_expoe_rascunho_revisao_versao_anterior_ou_revogada(repo, palavra_oculta):
    _cenario_documentos(repo)
    pid_admin = repo.pessoa(repo.igreja_a, tipo="pastor")
    uid_admin = repo.conta(repo.igreja_a, "admin", "pastor", pessoa_id=pid_admin)
    repo.responsavel_conhecimento(repo.igreja_a, pid_admin)

    visitante = service.Visitante(repo.igreja_a)
    canal_admin = service.InterlocutorCanal(
        igreja_id=repo.igreja_a,
        pessoa_id=pid_admin,
        identidade_confirmada=True,
    )
    painel_admin = repo.current_user(uid_admin)

    for ator in (visitante, canal_admin, painel_admin):
        assert service.consultar_publicado(Mock(), ator, palavra_oculta) == []


# --------------------------------------------------------------------------
# 3. Isolamento entre igrejas
# --------------------------------------------------------------------------
def test_isolamento_estrito_entre_igrejas_para_todos_os_interlocutores(repo):
    docs = _cenario_documentos(repo)
    pid_a = repo.pessoa(repo.igreja_a, tipo="pastor")
    uid_a = repo.conta(repo.igreja_a, "admin", "pastor", pessoa_id=pid_a)
    pid_b = repo.pessoa(repo.igreja_b, tipo="pastor")
    uid_b = repo.conta(repo.igreja_b, "admin", "pastor", pessoa_id=pid_b)

    # Admin da Igreja A jamais vê documento da Igreja B (nem via painel nem via canal).
    for ator_a in (
        service.Visitante(repo.igreja_a),
        service.InterlocutorCanal(repo.igreja_a, pid_a, identidade_confirmada=True),
        repo.current_user(uid_a),
    ):
        achados = service.consultar_publicado(Mock(), ator_a, "outra igreja")
        assert achados == []
        todos = service.consultar_publicado(Mock(), ator_a, "protocolo")
        assert docs["pub_igreja_b"] not in _ids(todos)

    # Pessoa da Igreja B informada sob igreja_id da Igreja A não eleva privilégio nem vaza Igreja B.
    cruzado = service.InterlocutorCanal(
        igreja_id=repo.igreja_a,
        pessoa_id=pid_b,
        identidade_confirmada=True,
    )
    assert _ids(service.consultar_publicado(Mock(), cruzado, "protocolo")) == {
        docs["pub_visitante"]
    }
    assert service.consultar_publicado(Mock(), cruzado, "outra igreja") == []

    # Igreja B vê apenas seu próprio documento.
    canal_b = service.InterlocutorCanal(repo.igreja_b, pid_b, identidade_confirmada=True)
    assert _ids(service.consultar_publicado(Mock(), canal_b, "protocolo")) == {
        docs["pub_igreja_b"]
    }
    assert _ids(service.consultar_publicado(Mock(), repo.current_user(uid_b), "protocolo")) == {
        docs["pub_igreja_b"]
    }


# --------------------------------------------------------------------------
# 4. Autorização progressiva e fail-closed para InterlocutorCanal confirmado
# --------------------------------------------------------------------------
@pytest.mark.parametrize("tipo", list(TIPOS_PESSOA_MEMBRO))
def test_membro_confirmado_sem_conta_ve_publico_e_membros_sem_papeis(repo, tipo):
    docs = _cenario_documentos(repo)
    pid = repo.pessoa(repo.igreja_a, tipo=tipo)
    interlocutor = service.InterlocutorCanal(
        igreja_id=repo.igreja_a,
        pessoa_id=pid,
        identidade_confirmada=True,
    )
    assert _ids(service.consultar_publicado(Mock(), interlocutor, "protocolo")) == {
        docs["pub_visitante"],
        docs["pub_membros"],
    }


@pytest.mark.parametrize("tipo", ["visitante", "contato"])
def test_nao_membro_confirmado_sem_conta_nao_ve_documentos_de_membros(repo, tipo):
    docs = _cenario_documentos(repo)
    pid = repo.pessoa(repo.igreja_a, tipo=tipo)
    interlocutor = service.InterlocutorCanal(
        igreja_id=repo.igreja_a,
        pessoa_id=pid,
        identidade_confirmada=True,
    )
    assert _ids(service.consultar_publicado(Mock(), interlocutor, "protocolo")) == {
        docs["pub_visitante"]
    }


@pytest.mark.parametrize("motivo", ["arquivada", "sem_interesse", "inexistente"])
def test_pessoa_arquivada_sem_interesse_ou_inexistente_cai_para_acesso_minimo(repo, motivo):
    docs = _cenario_documentos(repo)
    if motivo == "inexistente":
        pid = uuid4()
    else:
        pid = repo.pessoa(
            repo.igreja_a,
            tipo="pastor",
            arquivada=(motivo == "arquivada"),
            sem_interesse=(motivo == "sem_interesse"),
        )
        # Mesmo com conta ativa e papel admin vinculada, a pessoa inválida trava tudo.
        repo.conta(repo.igreja_a, "admin", "pastor", pessoa_id=pid)

    interlocutor = service.InterlocutorCanal(
        igreja_id=repo.igreja_a,
        pessoa_id=pid,
        identidade_confirmada=True,
    )
    assert _ids(service.consultar_publicado(Mock(), interlocutor, "protocolo")) == {
        docs["pub_visitante"]
    }


@pytest.mark.parametrize("status", [None, "", "inativo", "revogado", "pendente"])
def test_conta_nao_ativa_nao_concede_papeis_no_canal(repo, status):
    docs = _cenario_documentos(repo)
    pid = repo.pessoa(repo.igreja_a, tipo="membro")
    repo.conta(repo.igreja_a, "pastor", "admin", pessoa_id=pid, status=status)
    interlocutor = service.InterlocutorCanal(
        igreja_id=repo.igreja_a,
        pessoa_id=pid,
        identidade_confirmada=True,
    )
    assert _ids(service.consultar_publicado(Mock(), interlocutor, "protocolo")) == {
        docs["pub_visitante"],
        docs["pub_membros"],
    }


def test_conta_sem_clerk_ou_duplicada_nao_concede_papeis_no_canal(repo):
    docs = _cenario_documentos(repo)

    # Sem clerk_user_id (ex.: convite/linha legada): não concede papel.
    pid_sem_clerk = repo.pessoa(repo.igreja_a, tipo="membro")
    repo.conta(repo.igreja_a, "pastor", pessoa_id=pid_sem_clerk, clerk_user_id=None)
    assert _ids(
        service.consultar_publicado(
            Mock(),
            service.InterlocutorCanal(repo.igreja_a, pid_sem_clerk, identidade_confirmada=True),
            "protocolo",
        )
    ) == {docs["pub_visitante"], docs["pub_membros"]}

    # Duas contas ativas para a mesma pessoa (inconsistência): falha fechada nos papéis.
    pid_duplicado = repo.pessoa(repo.igreja_a, tipo="membro")
    repo.conta(repo.igreja_a, "pastor", pessoa_id=pid_duplicado, clerk_user_id="clerk_1")
    repo.conta(repo.igreja_a, "admin", pessoa_id=pid_duplicado, clerk_user_id="clerk_2")
    assert _ids(
        service.consultar_publicado(
            Mock(),
            service.InterlocutorCanal(repo.igreja_a, pid_duplicado, identidade_confirmada=True),
            "protocolo",
        )
    ) == {docs["pub_visitante"], docs["pub_membros"]}


def test_lider_confirmado_ve_somente_seus_publicos_e_nao_outros_papeis(repo):
    docs = _cenario_documentos(repo)
    pid = repo.pessoa(repo.igreja_a, tipo="lider")
    repo.conta(repo.igreja_a, "lider_celula", pessoa_id=pid)
    interlocutor = service.InterlocutorCanal(
        igreja_id=repo.igreja_a,
        pessoa_id=pid,
        identidade_confirmada=True,
    )
    assert _ids(service.consultar_publicado(Mock(), interlocutor, "protocolo")) == {
        docs["pub_visitante"],
        docs["pub_membros"],
        docs["pub_celula"],
    }


def test_admin_ou_pastor_no_canal_nao_fura_publico_restrito_de_outro_papel(repo):
    docs = _cenario_documentos(repo)
    pid = repo.pessoa(repo.igreja_a, tipo="pastor")
    repo.conta(repo.igreja_a, "admin", "pastor", pessoa_id=pid)
    repo.responsavel_conhecimento(repo.igreja_a, pid)
    interlocutor = service.InterlocutorCanal(
        igreja_id=repo.igreja_a,
        pessoa_id=pid,
        identidade_confirmada=True,
    )
    achados = _ids(service.consultar_publicado(Mock(), interlocutor, "protocolo"))
    assert achados == {
        docs["pub_visitante"],
        docs["pub_membros"],
        docs["pub_pastor"],
        docs["pub_admin"],
    }
    assert docs["pub_operador"] not in achados
    assert docs["pub_celula"] not in achados


# --------------------------------------------------------------------------
# 5. Limite pós-autorização, formato seguro e bordas de entrada
# --------------------------------------------------------------------------
def test_limite_so_conta_documentos_autorizados_e_omite_metadados_editoriais(repo):
    _, aberto = repo.documento(
        repo.igreja_a,
        titulo="Orientação aberta",
        conteudo="Aviso fictício disponível ao visitante.",
        publicos=(PUBLICO_VISITANTE,),
    )
    for idx in range(25):
        repo.documento(
            repo.igreja_a,
            titulo=f"Restrito {idx}",
            conteudo="Aviso fictício exclusivo de pastores.",
            publicos=("papel:pastor",),
        )

    achados = service.consultar_publicado(Mock(), service.Visitante(repo.igreja_a), "aviso", limite=5)
    assert len(achados) == 1
    assert achados[0]["versao_id"] == aberto
    assert set(achados[0]) == {"titulo", "versao_id", "secao", "trecho", "ordem"}


@pytest.mark.parametrize("consulta", ["", "   ", "?!...", "\x00\x00", None])
def test_consulta_sem_palavras_retorna_vazio_sem_erro_http(repo, consulta):
    _cenario_documentos(repo)
    visitante = service.Visitante(repo.igreja_a)
    assert service.consultar_publicado(Mock(), visitante, consulta) == []
    assert repo.consultas == []


def test_consulta_longa_tem_limite_de_caracteres_e_termos():
    texto_longo = " ".join(f"palavra{i}" for i in range(40))
    termos = service.termos_consulta_publicada(texto_longo)
    assert len(termos) == service.MAX_TERMOS_CONSULTA
    assert service.termos_consulta_publicada("a" * 300) == ["a" * service.MAX_CONSULTA_CARACTERES]


@pytest.mark.parametrize("limite", [0, -1, True, False, "5"])
def test_limite_invalido_e_recusado(repo, limite):
    with pytest.raises(ValueError):
        service.consultar_publicado(Mock(), service.Visitante(repo.igreja_a), "aviso", limite=limite)


def test_current_user_desligado_recebe_403_mesmo_com_consulta_vazia(repo):
    uid = repo.conta(repo.igreja_a, "membro", status="revogado")
    with pytest.raises(HTTPException) as erro:
        service.consultar_publicado(Mock(), repo.current_user(uid), "   ")
    assert erro.value.status_code == 403


@pytest.mark.parametrize("mudanca", ["revogacao", "papel", "arquivamento", "vinculo"])
def test_canal_revalida_acesso_na_leitura_do_conteudo(repo, monkeypatch, mudanca):
    docs = _cenario_documentos(repo)
    pid = repo.pessoa(repo.igreja_a, tipo="pastor")
    uid = repo.conta(repo.igreja_a, "pastor", pessoa_id=pid)
    interlocutor = service.InterlocutorCanal(repo.igreja_a, pid, identidade_confirmada=True)
    assert docs["pub_pastor"] in _ids(service.consultar_publicado(Mock(), interlocutor, "protocolo"))

    def antes_da_leitura(db, sql, **params):
        if "from conhecimento_versoes" in sql:
            if mudanca == "revogacao":
                repo.contas[uid]["status"] = "revogado"
            elif mudanca == "papel":
                repo.papeis[uid] = {"admin"}
            elif mudanca == "arquivamento":
                repo.pessoas[pid]["arquivada_em"] = repo._agora()
            else:
                repo.contas[uid]["pessoa_id"] = uuid4()
        return repo.rows(db, sql, **params)

    monkeypatch.setattr(service, "rows", antes_da_leitura)
    esperado = {docs["pub_visitante"]}
    if mudanca != "arquivamento":
        esperado.add(docs["pub_membros"])
    if mudanca == "papel":
        esperado.add(docs["pub_admin"])
    repo.consultas.clear()
    assert _ids(service.consultar_publicado(Mock(), interlocutor, "protocolo")) == esperado
    assert len(repo.consultas) == 1


def test_busca_do_robo_sempre_usa_publico_institucional(repo):
    docs = _cenario_documentos(repo)
    assert _ids(service.consultar_publico_do_robo(Mock(), repo.igreja_a, "protocolo")) == {
        docs["pub_visitante"]
    }
