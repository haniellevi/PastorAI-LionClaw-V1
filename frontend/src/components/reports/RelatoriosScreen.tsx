"use client";

import { useVisibleInterval } from "@/lib/use-visible-interval";
import "../cells/operations-ux-v2.css";

/**
 * Tela #relatorios (legada, deep-link — delta-012). Relatórios de célula da
 * semana: um card com os RECEBIDOS e outro com os que faltam entregar.
 *
 * Cada linha é uma REUNIÃO materializada (`celula_reuniao`), nunca uma célula
 * abstrata: célula sem reunião na semana simplesmente não aparece. As abas
 * Semana atual / Histórico trocam a semana ISO consultada — a atual fica a
 * cargo do backend (sem `?semana=`) e o histórico é derivado em
 * `America/Sao_Paulo`, nunca no fuso do navegador.
 *
 * A status-pill (Pendente / Atrasado) reflete o status classificado pelo
 * BACKEND — o SLA de 2h após a reunião roda no servidor, em America/Sao_Paulo.
 * Nada de prazo é calculado no cliente.
 *
 * Um ÚNICO relógio do produto avança a cada 60s e governa as duas coisas que
 * dependem do tempo aqui: qual semana o Histórico consulta e quando refazemos a
 * busca (refresh silencioso, sem skeleton e sem limpar a tela). Vale para as
 * DUAS abas — histórico não é imutável: a reunião de domingo à noite vence o
 * SLA depois da meia-noite, e a virada de segunda promove uma semana nova a
 * histórica.
 *
 * Acesso restrito a pastor/admin (GET /reports exige a Central); um papel sem
 * permissão recebe 403 e a tela mostra o banner de erro.
 *
 * O modal de detalhe guarda o ID da reunião, não o objeto: assim ele acompanha
 * o polling em vez de congelar no status da hora em que foi aberto.
 *
 * Estados: loading (skeleton) · empty (sem reuniões) · populated · detail (modal).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { DataTable, type Column } from "@/components/ui/DataTable";
import { SessionExpiredError } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { ApiError } from "@/lib/dashboard-api";
import { Icon } from "@/lib/icons";
import {
  currentIsoWeekInSaoPaulo,
  fetchReports,
  IncompleteReportsError,
  formatMeetingDate,
  previousIsoWeekInSaoPaulo,
  splitReports,
  type ReportItem,
} from "@/lib/reports-api";

import { ReportDetailModal } from "./ReportDetailModal";

import { CoveragePill, WeeklyCoverage } from "./WeeklyCoverage";

import type { MeetingStatus } from "@/lib/weekly-coverage-api";

type Tab = "atual" | "historico";

/** Intervalo do refetch da semana corrente (ms) — ver o efeito de polling. */
const REFRESH_MS = 60_000;

export function RelatoriosScreen() {
  const { token, user, expireSession } = useAuth();
  return <ReportsForSession key={JSON.stringify([token, user?.appUserId, user?.churchId])} token={token} expireSession={expireSession} />;
}

function ReportsForSession({ token, expireSession }: {
  token: ReturnType<typeof useAuth>["token"];
  expireSession: () => void;
}) {
  const [coverage, setCoverage] = useState<{
    week: string;
    tick: number;
    meetings: ReadonlyMap<string, MeetingStatus>;
  } | null>(null);

  const [reports, setReports] = useState<ReportItem[]>([]);
  const [reportsTick, setReportsTick] = useState<number | null>(null);
  const [protectedMeetings, setProtectedMeetings] = useState<ReadonlySet<string>>(() => new Set());
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("atual");
  function selectTab(next: Tab) {
    if (tab === next) return;
    setCoverage(null);
    setReports([]);
    setReportsTick(null);
    setLoaded(false);
    setLoading(true);
    setDetailId(null);
    setTab(next);
  }

  // Guardamos o ID da reunião, não o objeto: o polling troca o array `reports`,
  // e uma cópia congelada deixaria o modal aberto exibindo o status antigo.
  const [detailId, setDetailId] = useState<string | null>(null);

  // Busca em voo (impede polls concorrentes) e sequência da requisição (impede
  // que uma resposta atrasada sobrescreva o resultado de uma carga mais nova).
  const inFlight = useRef(false);
  const latestRequest = useRef(0);

  // Relógio do produto: um único instante que avança a cada tick. Dele saem AS
  // DUAS coisas que dependem do tempo nesta tela — qual semana o Histórico
  // consulta e quando refazemos a busca. Sem ele, a aba aberta na virada de
  // segunda-feira continuaria presa na semana e nos status de antes.
  const [now, setNow] = useState(() => Date.now());

  // Semana atual NÃO manda `?semana=` (o backend resolve a semana corrente em
  // São Paulo); o histórico manda a semana anterior derivada NO MESMO fuso, a
  // partir do relógio acima — pelo fuso do navegador, ou com um instante
  // congelado na montagem, as duas abas acabariam na mesma semana.
  const semana = useMemo(
    () => (tab === "atual" ? undefined : previousIsoWeekInSaoPaulo(new Date(now))),
    [tab, now],
  );

  const coverageWeek = semana ?? currentIsoWeekInSaoPaulo(new Date(now));

  // Durante a nova consulta vale a última resposta: a etiqueta não pisca a cada minuto.
  const meetingStatus = (report: ReportItem) =>
    coverage?.week === coverageWeek && report.semana === coverageWeek
      ? coverage.meetings.get(report.id)
      : undefined;

  const handleSessionError = useCallback(
    (err: unknown): boolean => {
      if (err instanceof SessionExpiredError) {
        expireSession();
        return true;
      }
      return false;
    },
    [expireSession],
  );

  const load = useCallback(
    async (mode: "initial" | "retry" | "refresh", tick: number) => {
      if (!token) return;
      const background = mode === "refresh";
      // Um poll nunca concorre com uma busca em voo: pula o ciclo e tenta no
      // próximo. Cargas do usuário (initial/retry) não são puladas.
      if (background && inFlight.current) return;
      const requestId = ++latestRequest.current;
      inFlight.current = true;
      setReportsTick(null);
      if (!background) {
        if (mode === "initial") setLoading(true);
        setError(null);
      }
      try {
        const page = await fetchReports(token, semana);
        // Resposta obsoleta (a semana já mudou, ou uma carga mais nova começou):
        // não escreve nada — senão o histórico sobrescreveria a semana atual.
        if (requestId !== latestRequest.current) return;
        setReports(page.items);
        setReportsTick(tick);
        setLoaded(true);
        setError(null);
      } catch (err) {
        if (requestId !== latestRequest.current || handleSessionError(err)) return;
        // Falha de poll é silenciosa: mantém na tela os dados já carregados,
        // sem piscar banner de erro, e tenta de novo no ciclo seguinte.
        if (!background || err instanceof IncompleteReportsError) {
          setError(
            (err instanceof ApiError || err instanceof IncompleteReportsError) ? err.message : "Não foi possível carregar os relatórios.",
          );
        }
      } finally {
        if (requestId === latestRequest.current) {
          inFlight.current = false;
          if (!background) setLoading(false);
        }
      }
    },
    [token, semana, handleSessionError],
  );

  // Espelho sempre atual de `load`, para o efeito do tick não precisar dele nas
  // dependências (senão cada mudança de semana dispararia um refresh extra).
  // Declarado ANTES do efeito do tick: efeitos rodam na ordem de declaração,
  // então quando o refresh acontece o `load` já enxerga a semana recalculada.
  const loadRef = useRef(load);
  const tickRef = useRef(now);
  useEffect(() => {
    loadRef.current = load;
    tickRef.current = now;
  });

  // Carga dirigida pelo usuário/contexto: montagem, troca de aba e virada de
  // semana (quando `semana` muda, `load` muda junto).
  useEffect(() => {
    void load("initial", tickRef.current);
    return () => { latestRequest.current += 1; };
  }, [load]);

  // ÚNICO relógio da tela: avança o instante a cada 60s. Não busca nada aqui —
  // só move o tempo, para a semana do Histórico ser recalculada na renderização
  // antes de qualquer requisição. Morre no unmount.
  useVisibleInterval(() => setNow(Date.now()), REFRESH_MS);

  // Depois que o tick re-renderizou (semana já recalculada), refaz a busca em
  // silêncio — nas DUAS abas. O status pendente/atrasado é do BACKEND (SLA de
  // data+hora+2h em São Paulo) e nada é recalculado aqui; o Histórico também
  // muda, porque a reunião de domingo à noite vence o SLA depois da meia-noite
  // e porque a virada de segunda promove uma nova semana a histórica.
  // Na virada, `load` muda junto e o efeito acima já dispara a busca da semana
  // nova; a guarda `inFlight` faz este refresh pular o ciclo em vez de duplicar.
  const skipFirstTick = useRef(true);
  useEffect(() => {
    if (skipFirstTick.current) {
      skipFirstTick.current = false;
      return;
    }
    void loadRef.current("refresh", now);
  }, [now]);

  const meetingKey = (report: ReportItem) => JSON.stringify([report.semana, report.id]);
  const mismatches = reports.filter((report) => {
    const status = meetingStatus(report);
    return status !== undefined && (status === "cancelada" || (status === "enviado") !== (report.status === "recebido"));
  });
  // Uma omissão posterior não desfaz a divergência registrada para esta sessão e semana.
  const newlyProtected = mismatches.map(meetingKey).filter((key) => !protectedMeetings.has(key));
  if (newlyProtected.length > 0) {
    setProtectedMeetings(new Set([...protectedMeetings, ...newlyProtected]));
  }
  const mismatchedIds = new Set(mismatches.map((report) => report.id));
  const divergentes = reports.filter((report) =>
    mismatchedIds.has(report.id)
    || (protectedMeetings.has(meetingKey(report))
      && !(reportsTick === now && coverage?.tick === now
        && report.status === "recebido" && meetingStatus(report) === "enviado")),
  );
  const divergentIds = new Set(divergentes.map((report) => report.id));
  const { recebidos, pendentes } = splitReports(reports.filter((report) => !divergentIds.has(report.id)));

  // O item do modal é DERIVADO do array atual: quando o poll traz a mesma
  // reunião já enviada (ou atrasada), o modal aberto acompanha na hora.
  const detail = useMemo(
    () => (detailId ? reports.find((r) => r.id === detailId && r.semana === coverageWeek) ?? null : null),
    [detailId, reports, coverageWeek],
  );

  // Reunião sumiu do resultado (mudou de semana, foi cancelada): fecha o modal e
  // esquece o ID — sem isso, um poll futuro que a trouxesse de volta reabriria
  // o diálogo sozinho.
  useEffect(() => {
    if (detailId !== null && !reports.some((r) => r.id === detailId && r.semana === coverageWeek)) {
      setDetailId(null);
    }
  }, [detailId, reports, coverageWeek]);

  const showSkeleton = loading && !loaded;
  const reunioesTotal = recebidos.length + pendentes.length + divergentes.length;

  const recebidosColumns: Array<Column<ReportItem>> = useMemo(
    () => [
      {
        header: "Célula",
        cell: (r) => <span className="nm">{r.celulaNome ?? "—"}</span>,
      },
      { header: "Reunião", cell: (r) => formatMeetingDate(r.dataReuniao) },
      { header: "Presentes", numeric: true, cell: (r) => r.presentes ?? "—" },
      { header: "Visitantes", numeric: true, cell: (r) => r.visitantes ?? "—" },
      {
        header: "Relatório",
        cell: (r) => (
          <button
            type="button"
            className="btn btn-sm"
            aria-label={`Ver relatório de ${r.celulaNome ?? "Célula"}, reunião de ${formatMeetingDate(r.dataReuniao)}`}
            onClick={(e) => {
              e.stopPropagation();
              setDetailId(r.id);
            }}
          >
            Ver relatório
          </button>
        ),
      },
    ],
    [],
  );

  return (
    <div className="screen operations-screen reports-screen ops-v2" key="relatorios">
      <div className="screen-head">
        <div className="titles">
          <h2>Relatórios de células</h2>
          <p>Acompanhe o que chegou e o que ainda precisa de cuidado nesta semana.</p>
        </div>
        <div className="actions">
          <div className="tabs" role="group" aria-label="Período dos relatórios">
            <button
              type="button"
              className={`tab${tab === "atual" ? " active" : ""}`}
              aria-pressed={tab === "atual"}
              onClick={() => selectTab("atual")}
            >
              Semana atual
            </button>
            <button
              type="button"
              className={`tab${tab === "historico" ? " active" : ""}`}
              aria-pressed={tab === "historico"}
              onClick={() => selectTab("historico")}
            >
              Histórico
            </button>
          </div>
        </div>
      </div>

      <p className="ops-period-note" role="status">{tab === "atual" ? "Reuniões da semana atual." : "Histórico das reuniões da semana anterior."} Datas no horário de São Paulo.</p>

      {error ? (
        <div className="error-banner" role="alert">
          <Icon name="alert" />
          <span>{error}</span>
          <button type="button" className="btn btn-sm" onClick={() => void load("retry", now)} disabled={loading}>
            Tentar novamente
          </button>
        </div>
      ) : null}

      <div className="reports-workspace">
      {showSkeleton ? (
        Array.from({ length: 2 }).map((_, i) => (
          <div className="card card-pad" key={i}>
            {Array.from({ length: 3 }).map((__, j) => (
              <div className="list-row skeleton" key={j}>
                <div style={{ flex: 1 }}>
                  <div className="sk-line sk-md" />
                  <div className="sk-line sk-sm" />
                </div>
              </div>
            ))}
          </div>
        ))
      ) : error && !loaded ? null : reunioesTotal === 0 ? (
        <div className="card">
          <div className="empty-state" style={{ padding: "var(--s6)" }}>
            <Icon name="document" />
            <p>
              <strong>{tab === "atual" ? "Nenhuma reunião registrada para exibir nesta semana." : "Nenhuma reunião registrada para exibir na semana anterior."}</strong> Os
              relatórios aparecem aqui depois que as reuniões forem agendadas
              pelos líderes.
            </p>
          </div>
        </div>
      ) : (
        <>
          {divergentes.length > 0 && (
            <section className="card card-pad" aria-label="Relatórios com situação divergente">
              <h3>Relatórios com situação divergente <span className="count">· {divergentes.length}</span></h3>
              <p>As consultas retornaram situações diferentes. Atualize para conferir.</p>
              <button type="button" className="btn btn-sm" onClick={() => setNow(Date.now())}>Atualizar consultas</button>
              <ul>{divergentes.map((report) => (
                <li key={report.id}>
                  <button type="button" className="btn btn-sm" onClick={() => setDetailId(report.id)}>
                    {report.celulaNome ?? "Célula"} · {formatMeetingDate(report.dataReuniao)} · Situação divergente
                  </button>
                </li>
              ))}</ul>
            </section>
          )}
          <div className="card reports-pending">
            <div className="panel-title">
              <Icon name="alert" /> Ainda não recebidos
              <span className="count">· {pendentes.length} {pendentes.length === 1 ? "reunião" : "reuniões"}</span>
            </div>
            {pendentes.length === 0 ? (
              <div className="empty-state" style={{ padding: "var(--s5)" }}>
                <Icon name="check" />
                <p>
                  <strong>
                    {divergentes.length ? "Nenhum relatório a exibir nesta lista." : "Nenhum relatório pendente."}
                  </strong>
                </p>
              </div>
            ) : (
              <div>
                {pendentes.map((r) => {
                  const status = meetingStatus(r);
                  return (
                    <div className={`list-row${status === "atrasado" ? " overdue" : ""}`} key={r.id}>
                      <div style={{ flex: "1 1 auto" }}>
                        <div className="nm">{r.celulaNome ?? "—"}</div>
                        <div className="sub">Reunião de {formatMeetingDate(r.dataReuniao)}</div>
                      </div>
                      <CoveragePill status={status} />
                      <button type="button" className="btn btn-sm" aria-label={`Ver relatório de ${r.celulaNome ?? "Célula"}, reunião de ${formatMeetingDate(r.dataReuniao)}`} onClick={() => setDetailId(r.id)}>
                        Ver relatório
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="card reports-received">
            <div className="panel-title">
              <Icon name="check" /> Recebidos
              <span className="count">· {recebidos.length} de {reunioesTotal} {reunioesTotal === 1 ? "reunião" : "reuniões"}</span>
            </div>
            <DataTable
              columns={recebidosColumns}
              rows={recebidos}
              rowKey={(r) => r.id}
              empty={{
                icon: "document",
                title: divergentes.length ? "Nenhum relatório confirmado neste grupo." : "Nenhum relatório recebido ainda.",
                hint: "Os relatórios enviados pelos líderes aparecem aqui.",
              }}
              onRowClick={(r) => setDetailId(r.id)}
            />
          </div>
        </>
      )}

      {token && (
        <WeeklyCoverage
          key={JSON.stringify([token, coverageWeek])}
          token={token}
          week={coverageWeek}
          tick={now}
          onSessionExpired={expireSession}
          onCoverage={setCoverage}
        />
      )}
      </div>

      {detail ? <ReportDetailModal report={detail} coverageStatus={meetingStatus(detail)} divergent={divergentIds.has(detail.id)} onClose={() => setDetailId(null)} /> : null}
    </div>
  );
}
