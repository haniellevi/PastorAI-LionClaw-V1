"use client";

import { useEffect, useId, useState } from "react";

import { StatusPill, type PillTone } from "@/components/dashboard/StatusPill";
import { SessionExpiredError } from "@/lib/api";
import { ApiError } from "@/lib/dashboard-api";
import { Icon } from "@/lib/icons";
import { fetchWeeklyCoverage, type MeetingStatus } from "@/lib/weekly-coverage-api";
import { formatMeetingDate } from "@/lib/reports-api";

type Rows = Awaited<ReturnType<typeof fetchWeeklyCoverage>>;
type CoverageState = { status: "error" | "unavailable" } | { status: "ready"; rows: Rows };

const pills: Record<MeetingStatus, { label: string; tone: PillTone }> = {
  agendada: { label: "Agendada", tone: "muted" },
  horario_indefinido: { label: "Sem horário", tone: "muted" },
  pendente: { label: "Pendente", tone: "warn" },
  atrasado: { label: "Atrasado", tone: "danger" },
  enviado: { label: "Recebido", tone: "ok" },
  cancelada: { label: "Cancelada", tone: "muted" },
};

export function CoveragePill({ status }: { status?: MeetingStatus }) {
  const pill = status && pills[status];
  return <StatusPill tone={pill ? pill.tone : "muted"}>{pill ? pill.label : "Situação indisponível"}</StatusPill>;
}

/** Uma lista só: o servidor devolve em separado as células cuja agenda antiga ele não guardou. */
function cellsWithoutMeeting({ missing, unknownSchedule }: Rows) {
  return [
    ...missing.map(({ celula_id, celula_nome, agenda }) => ({
      id: celula_id,
      nome: celula_nome,
      nota: [
        agenda.data_prevista && `Data prevista: ${formatMeetingDate(agenda.data_prevista)}`,
        agenda.horario_indefinido && "Sem horário",
      ].filter(Boolean).join(" · "),
    })),
    ...(unknownSchedule ?? []).map(({ celula_id, celula_nome }) => ({ id: celula_id, nome: celula_nome, nota: "" })),
  ];
}

export function WeeklyCoverage({ token, week, tick, onSessionExpired, onCoverage }: {
  token: string;
  week: string;
  tick: number;
  onSessionExpired: () => void;
  onCoverage?: (coverage: { week: string; tick: number; meetings: ReadonlyMap<string, MeetingStatus> } | null) => void;
}) {
  const heading = useId();
  // Guarda a última resposta até a próxima chegar: a lista não some a cada minuto.
  const [state, setState] = useState<CoverageState | null>(null);

  useEffect(() => {
    const request = new AbortController();
    void fetchWeeklyCoverage(token, week, request.signal).then(
      (rows) => {
        if (request.signal.aborted) return;
        setState({ status: "ready", rows });
        onCoverage?.({ week, tick, meetings: rows.meetings });
      },
      (error: unknown) => {
        if (request.signal.aborted) return;
        setState({ status: error instanceof ApiError && error.status === 404 ? "unavailable" : "error" });
        onCoverage?.(null);
        if (error instanceof SessionExpiredError) onSessionExpired();
      },
    );

    return () => request.abort();
  }, [token, week, tick, onSessionExpired, onCoverage]);

  const rows = state?.status === "ready" ? state.rows : null;
  const cells = rows ? cellsWithoutMeeting(rows) : [];
  const declared = rows?.declared ?? [];
  const conflicts = rows?.conflicts ?? [];
  const cancelled = rows?.cancelledWithSubmission ?? [];

  return (
    <section className="card reports-coverage" aria-labelledby={heading}>
      <h3 id={heading} className="panel-title">
        <Icon name="calendar" /> Células sem reunião registrada
        {rows ? <span className="count">· {cells.length} {cells.length === 1 ? "célula" : "células"}</span> : null}
      </h3>
      {!rows ? (
        <p className="section-body" role="status">
          {!state
            ? "Consultando as reuniões da semana…"
            : state.status === "unavailable"
              ? "A lista de células sem reunião registrada ainda não está disponível."
              : "Não foi possível consultar as células sem reunião registrada."}
        </p>
      ) : cells.length === 0 ? (
        <div className="empty-state" style={{ padding: "var(--s5)" }}>
          <Icon name="check" />
          <p role="status">
            <strong>Nenhuma célula sem reunião registrada.</strong>
          </p>
        </div>
      ) : (
        <div>
          {cells.map(({ id, nome, nota }) => (
            <div className="list-row" key={id}>
              <div style={{ flex: "1 1 auto" }}>
                <div className="nm">{nome}</div>
                {nota ? <div className="sub">{nota}</div> : null}
              </div>
            </div>
          ))}
        </div>
      )}
      {declared.length + conflicts.length + cancelled.length > 0 ? (
        <div className="section-body">
          {declared.length > 0 ? (
            <>
              <h4>Ausências declaradas</h4>
              <ul>{declared.map((row) => <li key={row.celula_id}>{row.celula_nome}</li>)}</ul>
            </>
          ) : null}
          {conflicts.length + cancelled.length > 0 ? (
            <>
              <h4>Conflitos na cobertura</h4>
              <ul>
                {conflicts.map((row) => (
                  <li key={row.celula_id}>{row.celula_nome} · {row.labels.join("; ")}</li>
                ))}
                {cancelled.map((row) => (
                  <li key={row.id}>{row.celula_nome} · {formatMeetingDate(row.date)} · Reunião cancelada com envio registrado</li>
                ))}
              </ul>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
