"use client";

import { useEffect, useId, useState } from "react";

import { StatusPill, type PillTone } from "@/components/dashboard/StatusPill";
import { SessionExpiredError } from "@/lib/api";
import { ApiError } from "@/lib/dashboard-api";
import { fetchWeeklyCoverage, type MeetingStatus } from "@/lib/weekly-coverage-api";
import { formatMeetingDate } from "@/lib/reports-api";

type CoverageState =
  | { status: "error" | "unavailable"; tick: number }
  | { status: "ready"; tick: number; rows: Awaited<ReturnType<typeof fetchWeeklyCoverage>> };

const pills: Record<MeetingStatus, { label: string; tone: PillTone }> = {
  agendada: { label: "Agendada", tone: "muted" },
  horario_indefinido: { label: "Falta definir o horário", tone: "muted" },
  pendente: { label: "Pendente", tone: "warn" },
  atrasado: { label: "Atrasado", tone: "danger" },
  enviado: { label: "Recebido", tone: "ok" },
  cancelada: { label: "Cancelada", tone: "muted" },
};

export function CoveragePill({ status }: { status?: MeetingStatus }) {
  const pill = status && pills[status];
  return <StatusPill tone={pill ? pill.tone : "muted"}>{pill ? pill.label : "Situação indisponível"}</StatusPill>;
}

export function WeeklyCoverage({ token, week, tick, onSessionExpired, onCoverage }: {
  token: string;
  week: string;
  tick: number;
  onSessionExpired: () => void;
  onCoverage?: (coverage: { week: string; tick: number; meetings: ReadonlyMap<string, MeetingStatus> }) => void;
}) {
  const heading = useId();
  const [state, setState] = useState<CoverageState | null>(null);

  useEffect(() => {
    const request = new AbortController();
    void fetchWeeklyCoverage(token, week, request.signal).then(
      (rows) => {
        if (request.signal.aborted) return;
        setState({ status: "ready", tick, rows });
        onCoverage?.({ week, tick, meetings: rows.meetings });
      },
      (error: unknown) => {
        if (request.signal.aborted) return;
        setState({ status: error instanceof ApiError && error.status === 404 ? "unavailable" : "error", tick });
        if (error instanceof SessionExpiredError) onSessionExpired();
      },
    );

    return () => request.abort();
  }, [token, week, tick, onSessionExpired, onCoverage]);

  const current = state?.tick === tick ? state : null;

  const unknownSchedule = current?.status === "ready" ? current.rows.unknownSchedule ?? [] : [];

  return (
    <section className="card card-pad" aria-labelledby={heading} style={{ overflowWrap: "anywhere" }}>
      <h3 id={heading} className="panel-title">Células sem reunião registrada</h3>
      {!current && <p role="status">Consultando registros da semana…</p>}
      {current?.status === "unavailable" && <p role="status">A lista de células sem reunião registrada ainda não está disponível.</p>}
      {current?.status === "error" && <p role="status">Não foi possível consultar as células sem reunião registrada.</p>}
      {current?.status === "ready" && (current.rows.missing.length === 0 ? (
        unknownSchedule.length === 0 && (
          <p role="status">Nenhuma célula sem reunião registrada na cobertura consultada.</p>
        )
      ) : (
        <ul>
          {current.rows.missing.map(({ celula_id, celula_nome, agenda }) => (
            <li key={celula_id}>
              <strong>{celula_nome}</strong>
              {agenda.data_prevista && <span> · Data prevista: {formatMeetingDate(agenda.data_prevista)}</span>}
              {agenda.horario_indefinido && <span> · Falta definir o horário</span>}
            </li>
          ))}
        </ul>
      ))}
      {unknownSchedule.length > 0 && (
        <>
          <h4>Histórico de agenda indisponível</h4>
          <p role="status">Não foi possível verificar a agenda da semana {week} para estas células.</p>
          <ul>{unknownSchedule.map((row) => <li key={row.celula_id}>{row.celula_nome}</li>)}</ul>
        </>
      )}
      {current?.status === "ready" && (
        <>
          {!!current.rows.declared?.length && (
            <>
              <h4>Ausências declaradas</h4>
              <ul>{current.rows.declared.map((row) => <li key={row.celula_id}>{row.celula_nome}</li>)}</ul>
            </>
          )}
          {!!(current.rows.conflicts?.length || current.rows.cancelledWithSubmission?.length) && (
            <>
              <h4>Conflitos na cobertura</h4>
              <ul>
                {current.rows.conflicts?.map((row) => (
                  <li key={row.celula_id}>{row.celula_nome} · {row.labels.join("; ")}</li>
                ))}
                {current.rows.cancelledWithSubmission?.map((row) => (
                  <li key={row.id}>{row.celula_nome} · {formatMeetingDate(row.date)} · Reunião cancelada com envio registrado</li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}
