"use client";

import "../cells/operations-ux-v2.css";

/**
 * Tela #enviar — panorama de multiplicações (somente leitura).
 *
 * O fluxo de multiplicação foi unificado no módulo Células (PR3–PR9): a
 * multiplicação NASCE como solicitação na tela "Minha Célula" (líder) e é
 * DECIDIDA na "Central de Célula" (pastor/admin). Esta tela do estágio Enviar
 * mostra o panorama consolidado de multiplicações e permite à coordenação
 * registrar avaliações humanas de aptidão, sem nomear líderes.
 *
 * GET /multiplicacoes é superfície da Central; para papéis sem esse acesso a
 * tela mostra um aviso apontando para onde a multiplicação acontece.
 *
 * As coleções GET /enviar/pessoas e /enviar/historico podem estar ausentes no
 * servidor publicado (404). Nesse caso o panorama mostra indisponibilidade
 * explícita e a seção de Aptidão só monta busca, detalhe e decisão depois que a
 * coleção de pessoas responde 200. A capacidade só muda com uma resposta da
 * coleção de pessoas: Atualizar na aba Histórico mantém o último valor conhecido.
 */
import { useCallback, useEffect, useState } from "react";

import { PaginatedLookup } from "../lookups/PaginatedLookup";
import { fetchContactLookupPage, type ContactLookup } from "@/lib/lookup-api";
import { EnviarPanorama, type EnviarColecaoNome, type EnviarDisponibilidade } from "./EnviarPanorama";
import { PedidosLideranca } from "./PedidosLideranca";
import { MyRequestsList } from "../minha-celula/MyRequestsList";
import { AvaliacaoPanel } from "./AvaliacaoPanel";
import { StatusPill } from "@/components/dashboard/StatusPill";
import { SessionExpiredError } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { ApiError } from "@/lib/dashboard-api";
import { isHidden } from "@/lib/hidden-features";
import { Icon } from "@/lib/icons";
import { canSee } from "@/lib/permissions";
import {
  getMultiplicacoesList,
  type MultiplicacaoPendente,
  type MultiplicacaoRegistrada,
  type MultiplicacoesListOut,
} from "@/lib/multiplicacoes-api";

function formatDate(iso: string | null): string {
  if (!iso) return "Sem data";
  const datePart = iso.split("T")[0] ?? iso;
  const [y, m, d] = datePart.split("-");
  if (!y || !m || !d) return iso;
  return `${d}/${m}/${y}`;
}

function payloadName(p: MultiplicacaoPendente): string {
  const nome = p.payload_proposto?.["nome_nova_celula"];
  return typeof nome === "string" && nome ? nome : "Nova célula";
}

type CapacidadeAvaliacao = "verificando" | EnviarDisponibilidade;

export function EnviarScreen() {
  const auth = useAuth();
  const central = auth.user?.roles.some(role => role === "admin" || role === "pastor");
  return <EnviarScreenSession key={JSON.stringify([auth.token, central])} {...auth} />;
}

function EnviarScreenSession({ token, user, expireSession }: ReturnType<typeof useAuth>) {
  const canEvaluate = user?.roles.some(role => role === "admin" || role === "pastor") ?? false;
  const [requestsReload, setRequestsReload] = useState(0);
  const [requestNotice, setRequestNotice] = useState("");
  const canRequest = canEvaluate || (user?.roles.includes("lider_celula") ?? false);
  const canOpenPeople = user ? canSee("contatos", user.roles) : false;
  const [revisaoCapacidade, setRevisaoCapacidade] = useState(0);
  const [pedidosDisponiveis, setPedidosDisponiveis] = useState(false);
  const showAbertura = !isHidden("pedidoAbrirCelula");
  const showNomeacao = !isHidden("pedidoNomearLider");
  const pedidosAtalho = pedidosDisponiveis
    ? [showNomeacao ? "nomeação" : "", showAbertura ? "abertura" : ""].filter(Boolean).join(" ou ")
    : "";
  const showPanorama = canEvaluate && !isHidden("panoramaEnviar");
  const [candidate, setCandidate] = useState<ContactLookup | null>(null);
  const loadCandidates = useCallback((q: string, page: number, signal: AbortSignal) =>
    fetchContactLookupPage(token!, { q, page, pageSize: 25, signal }), [token]);
  // Sem capacidade comprovada (200 da coleção de pessoas) nada de busca, detalhe ou decisão.
  const [capacidade, setCapacidade] = useState<CapacidadeAvaliacao>("verificando");
  const onDisponibilidade = useCallback((colecao: EnviarColecaoNome, estado: EnviarDisponibilidade) => {
    if (colecao !== "pessoas") return;
    // Erro transitório não derruba uma capacidade já confirmada (preserva o motivo em edição).
    setCapacidade(prev => (estado === "erro" && prev === "disponivel" ? prev : estado));
    if (estado === "indisponivel") setCandidate(null);
  }, []);

  const [data, setData] = useState<MultiplicacoesListOut | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [restricted, setRestricted] = useState(false);

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError(null);
    setRestricted(false);
    try {
      setData(await getMultiplicacoesList(token));
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        expireSession();
        return;
      }
      if (err instanceof ApiError && err.status === 403) {
        setRestricted(true);
      } else {
        setError(
          err instanceof ApiError
            ? err.message
            : "Não foi possível carregar as multiplicações.",
        );
      }
    } finally {
      setLoading(false);
    }
  }, [token, expireSession]);

  useEffect(() => {
    void load();
  }, [load]);

  const pendentes = data?.pendentes ?? [];
  const registradas = data?.registradas ?? [];

  return (
    <div className="screen journey-screen journey-screen--enviar ops-v2" key="enviar">
      <div className="screen-head">
        <div className="titles">
          <h2>Enviar</h2>
          <p>Acompanhe pedidos e registros que fortalecem a próxima geração.</p>
        </div>
        <div className="actions"><button type="button" className="btn" disabled={loading} onClick={() => { setPedidosDisponiveis(false); setRevisaoCapacidade(n => n + 1); setRequestsReload(n => n + 1); void load(); }}><Icon name="refresh" /> Atualizar</button></div>
      </div>
      <div className="info-banner" role="note">
        <Icon name="info" />
        <span>
          A multiplicação é <strong>solicitada</strong> pelo líder em{" "}
          <em>Minha Célula</em> e <strong>decidida</strong> pela Central em{" "}
          <em>Central de Célula</em>.{showPanorama ? " Aqui você acompanha o panorama." : null}
        </span>
      </div>

      {canRequest && token ? (
        showPanorama ? (
          <EnviarPanorama token={token} onExpired={expireSession} canDecide={canEvaluate} reloadToken={requestsReload} onDisponibilidade={onDisponibilidade} pedidosDisponiveis={pedidosDisponiveis} />
        ) : (
          <section className="card card-pad" aria-label="Atalhos de Enviar">
            <nav aria-label="Ações de Enviar" className="actions">
              {pedidosAtalho && <a href="#enviar-pedidos" onClick={event => {
                event.preventDefault();
                const target = document.getElementById("enviar-pedidos");
                target?.scrollIntoView({ block: "start" });
                target?.focus({ preventScroll: true });
              }}>Iniciar {pedidosAtalho}</a>}
              <a href="#minha-celula">Solicitar multiplicação em Minha Célula</a>
              {canEvaluate ? <a href="#central-celula">Decidir na Central de Célula</a> : null}
            </nav>
          </section>
        )
      ) : null}

      {canEvaluate && token ? <section className="card card-pad" aria-label="Avaliar aptidão">
        <h3>Aptidão à liderança</h3>
        {!showPanorama ? (
          canOpenPeople
            ? <p>A avaliação de aptidão já funciona no cadastro da pessoa, em <em>Admin</em>, <em>Pessoas</em>.</p>
            : <p>Procure a administração da igreja para a avaliação de aptidão.</p>
        )
          : capacidade === "verificando" ? <p role="status">Verificando disponibilidade da avaliação…</p>
          : capacidade === "erro" ? <p role="status">Não foi possível verificar a disponibilidade da avaliação agora. Use Atualizar.</p>
          : capacidade === "indisponivel" ? <p role="status">A lista de pessoas para avaliar ainda não aparece aqui. A avaliação fica no cadastro da pessoa: em <em>Admin</em>, toque em <em>Pessoas</em>, depois no nome, e procure <em>Avaliação de aptidão à liderança</em>. Só o administrador abre essa tela.</p>
          : <>
            <p>Selecione uma pessoa para consultar pendências e registrar a decisão da coordenação.</p>
            <PaginatedLookup label="Pessoa para avaliação" inputId="enviar-pessoa" loadPage={loadCandidates}
              selected={candidate} onSelect={setCandidate} getLabel={person => person.nome}
              onSessionExpired={expireSession} />
            {candidate ? <AvaliacaoPanel key={candidate.id} pessoaId={candidate.id} token={token} onExpired={expireSession} onSaved={() => setRequestsReload(n => n + 1)} /> : null}
          </>}
      </section> : null}

      {canRequest && token ? <section id="enviar-pedidos" tabIndex={-1} className="card card-pad" aria-label={pedidosAtalho ? "Nomeações" : "Meus pedidos"}>
        <PedidosLideranca token={token} onExpired={expireSession} abertura={showAbertura} nomeacao={showNomeacao} onDisponivel={setPedidosDisponiveis} revisaoCapacidade={revisaoCapacidade}
          onCreated={() => setRequestsReload(n => n + 1)} />
        {requestNotice ? <p role="status">{requestNotice}</p> : null}
        <MyRequestsList token={token} reloadToken={requestsReload} onToast={notice => setRequestNotice(notice.text)} />
      </section> : null}
      {error ? (
        <div className="error-banner" role="alert">
          <Icon name="alert" />
          <span>{error}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void load()}
            disabled={loading}
          >
            Tentar novamente
          </button>
        </div>
      ) : null}

      {restricted ? (
        <div className="card">
          <div className="empty-state" style={{ padding: "var(--s6)" }}>
            <Icon name="lock" />
            <p>
              <strong>Panorama restrito à Central de Célula.</strong> A
              multiplicação da sua célula é solicitada em <em>Minha Célula</em>.
            </p>
          </div>
        </div>
      ) : loading ? (
        <div className="card">
          <div className="queue">
            {Array.from({ length: 3 }).map((_, i) => (
              <div className="qitem skeleton" key={i}>
                <span className="qicon sk-icon" />
                <div className="qbody">
                  <div className="sk-line sk-md" />
                  <div className="sk-line sk-sm" />
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : error && !data ? null : (
        <>
          <div className="card">
            <div className="panel-title">
              Pendentes
              {pendentes.length ? (
                <span className="count">· {pendentes.length}</span>
              ) : null}
            </div>
            {pendentes.length === 0 ? (
              <div className="empty-state" style={{ padding: "var(--s6)" }}>
                <Icon name="send" />
                <p>
                  <strong>Nenhuma multiplicação aguardando decisão.</strong>
                </p>
              </div>
            ) : (
              <div className="queue">
                {pendentes.map((p: MultiplicacaoPendente) => (
                  <div className="qitem" key={p.id}>
                    <span className="qicon h">
                      <Icon name="user" />
                    </span>
                    <div className="qbody">
                      <strong>{payloadName(p)}</strong>
                      <div className="meta">
                        Solicitada em {formatDate(p.created_at)}
                      </div>
                    </div>
                    <StatusPill tone="warn">Aguardando</StatusPill>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="card">
            <div className="panel-title">
              Registradas
              {registradas.length ? (
                <span className="count">· {registradas.length}</span>
              ) : null}
            </div>
            {registradas.length === 0 ? (
              <div className="empty-state" style={{ padding: "var(--s6)" }}>
                <Icon name="check" />
                <p>
                  <strong>Nenhuma multiplicação registrada ainda.</strong>
                </p>
              </div>
            ) : (
              <div className="queue">
                {registradas.map((m: MultiplicacaoRegistrada) => (
                  <div className="qitem" key={m.id}>
                    <span className="qicon v">
                      <Icon name="check" />
                    </span>
                    <div className="qbody">
                      <strong>Multiplicação concluída</strong>
                      <div className="meta">
                        {m.data_prevista
                          ? `Data prevista ${formatDate(m.data_prevista)}`
                          : "Sem data prevista"}
                        {m.descendencia ? ` · descendência ${m.descendencia}` : ""}
                      </div>
                    </div>
                    <StatusPill tone="ok">Registrada</StatusPill>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
