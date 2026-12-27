import { ApiError, authedFetch } from "./dashboard-api";

interface Cell {
  celula_id: string;
  celula_nome: string;
}

interface MissingMeeting extends Cell {
  agenda: { data_prevista: string | null; horario_indefinido: boolean };
}

function isCell(value: unknown): value is Cell {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<Cell>;
  return typeof row.celula_id === "string" && row.celula_id.trim() !== ""
    && typeof row.celula_nome === "string" && row.celula_nome.trim() !== "";
}

const conflictLabels = {
  duplicidade: "Mais de uma declaração para a semana",
  coexistencia_com_reuniao: "Declaração e reunião registradas na mesma semana",
} as const;

function isConflict(value: unknown): value is Cell & { motivos: Array<keyof typeof conflictLabels> } {
  if (!isCell(value) || !("motivos" in value)) return false;
  return Array.isArray(value.motivos) && value.motivos.length > 0
    && value.motivos.every((reason) => typeof reason === "string" && Object.hasOwn(conflictLabels, reason));
}

function isMissingMeeting(value: unknown): value is MissingMeeting {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<MissingMeeting>;
  return typeof row.celula_id === "string" && typeof row.celula_nome === "string"
    && !!row.agenda && typeof row.agenda.horario_indefinido === "boolean"
    && (row.agenda.data_prevista === null || /^\d{4}-\d{2}-\d{2}$/.test(row.agenda.data_prevista));
}

const meetingStatuses = ["agendada", "horario_indefinido", "pendente", "atrasado", "enviado", "cancelada"] as const;
export type MeetingStatus = typeof meetingStatuses[number];

export async function fetchWeeklyCoverage(token: string, week: string, signal: AbortSignal) {
  const query = new URLSearchParams({ semana: week });
  const response = await authedFetch(token, `/reports/weekly-coverage?${query}`, {
    signal,
    cache: "no-store",
  });
  if (!response.ok) throw new ApiError(response.status, "Cobertura semanal indisponível.");
  const body = await response.json();
  if (body?.semana !== week || !Array.isArray(body.sem_reuniao)
      || !body.sem_reuniao.every(isMissingMeeting)) {
    throw new Error("Resposta de cobertura semanal inválida.");
  }
  if (!Array.isArray(body.reunioes)) throw new Error("Reuniões da cobertura indisponíveis.");
  const declared: unknown = body.ausencias_declaradas === undefined ? [] : body.ausencias_declaradas;
  const conflicts: unknown = body.conflitos === undefined ? [] : body.conflitos;
  const unknownSchedule: unknown = body.historico_agenda_desconhecido === undefined
    ? [] : body.historico_agenda_desconhecido;
  if (!Array.isArray(unknownSchedule) || !unknownSchedule.every(isCell)) {
    throw new Error("Histórico de agenda inválido na cobertura.");
  }
  if (!Array.isArray(declared) || !declared.every(isCell)
      || !Array.isArray(conflicts) || !conflicts.every(isConflict)) {
    throw new Error("Declarações ou conflitos inválidos na cobertura.");
  }

  const meetings = new Map<string, MeetingStatus>();
  const cancelledWithSubmission: Array<Cell & { id: string; date: string }> = [];
  for (const row of body.reunioes) {
    const meeting = row?.reuniao;
    if (typeof meeting?.reuniao_id !== "string" || !meetingStatuses.includes(meeting.status)
        || meetings.has(meeting.reuniao_id)) {
      throw new Error("Reunião inválida na cobertura semanal.");
    }
    const inconsistency = meeting.inconsistencia;
    if ((meeting.cancelada !== undefined && typeof meeting.cancelada !== "boolean")
        || (inconsistency != null && inconsistency !== "cancelada_com_envio")) {
      throw new Error("Indicador inválido na cobertura.");
    }
    if (inconsistency === "cancelada_com_envio" || (meeting.cancelada && meeting.status === "enviado")) {
      if (!isCell(row) || !("reuniao" in row) || meeting.cancelada !== true || meeting.status !== "enviado"
          || typeof meeting.data !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(meeting.data)) {
        throw new Error("Cancelamento com envio inválido na cobertura.");
      }
      cancelledWithSubmission.push({
        celula_id: row.celula_id, celula_nome: row.celula_nome,
        id: meeting.reuniao_id, date: meeting.data,
      });
    }
    meetings.set(meeting.reuniao_id, meeting.cancelada ? "cancelada" : meeting.status);
  }
  return {
    missing: body.sem_reuniao as MissingMeeting[],
    meetings,
    declared,
    unknownSchedule,
    conflicts: conflicts.map((row) => ({ ...row, labels: row.motivos.map((reason) => conflictLabels[reason]) })),
    cancelledWithSubmission,
  };
}
