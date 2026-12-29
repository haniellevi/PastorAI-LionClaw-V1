/**
 * Cliente da API de solicitações de campo sensível / multiplicação (célula).
 * Consome os endpoints do backend (cell_requests.py):
 *
 *   POST /cell-requests                        -> CellRequest        (201; nasce 'aguardando')
 *   GET  /cell-requests[?status=]              -> Page<CellRequest>  (líder: as suas; Central: da igreja)
 *   GET  /cell-requests/{id}                   -> CellRequestDetail  (+ trilha de eventos)
 *   PUT  /cell-requests/{id}/resubmit          -> CellRequest        (autor, só em ajuste_solicitado)
 *   POST /cell-requests/{id}/cancel            -> CellRequest        (autor)
 *   POST /cell-requests/{id}/approve           -> CellRequest        (Central; exige idempotency_key p/ multiplicação)
 *   POST /cell-requests/{id}/reject            -> CellRequest        (Central; observacao_central obrigatória)
 *   POST /cell-requests/{id}/request-adjustment -> CellRequest       (Central; observacao_central obrigatória)
 *
 * Contrato snake_case (`payload_proposto`, `observacao_central`, `decidido_em`).
 * 409 na criação = já existe solicitação aberta conflitante (matriz E13/6.8).
 * Reaproveita o transporte autenticado (authedFetch) e o envelope Page.
 */

import {
  ApiError,
  authedFetch,
  isRecord,
  readDetail,
  type Page,
} from "./dashboard-api";

export type { Page } from "./dashboard-api";

/**
 * Tipo da solicitação (discriminador de `payload_proposto`, 6.3):
 * alteração de dia/horário/endereço/anfitrião/auxiliar, transferência/remoção
 * de membro e multiplicação.
 */
export type CellRequestType =
  | "alterar_dia"
  | "alterar_horario"
  | "alterar_endereco"
  | "alterar_anfitriao"
  | "alterar_auxiliar"
  | "transferir_membro"
  | "remover_membro"
  | "multiplicacao"
  | "nomear_lider"
  | "abrir_celula";

/** Status do ciclo da solicitação. */
export type CellRequestStatus =
  | "aguardando"
  | "ajuste_solicitado"
  | "aprovada"
  | "rejeitada"
  | "cancelada";

/** Solicitação (CellRequestOut). `payload_proposto` mantém o snake_case do backend. */
export interface CellRequest {
  id: string;
  celula_id: string | null;
  celula_criada_id?: string | null;
  solicitante_id: string | null;
  pessoa_id: string | null;
  /** Nomes para quem decide: só na lista e no detalhe, e só nos servidores que os mandam. */
  celula_nome?: string | null;
  solicitante_nome?: string | null;
  /** Nome de cada id citado em `payload_proposto` (pessoas e célula de destino). */
  nomes_citados?: Record<string, string> | null;
  candidato_nome?: string | null;
  candidato_id?: string | null;
  versao_proposta?: number;
  tipo: string;
  status: string;
  payload_proposto: Record<string, unknown>;
  payload_atual: Record<string, unknown> | null;
  motivo: string | null;
  observacao_central: string | null;
  decidido_por: string | null;
  /** ISO-8601 ou null. */
  decidido_em: string | null;
  created_at: string | null;
  updated_at: string | null;
}

/** Evento append-only da trilha de auditoria (CellRequestEventOut). */
export interface CellRequestEvent {
  id: string;
  acao: string;
  autor_id: string | null;
  de_status: string | null;
  para_status: string | null;
  observacao: string | null;
  payload_snapshot: Record<string, unknown>;
  created_at: string | null;
}

/** Detalhe da solicitação com a trilha de eventos (CellRequestDetailOut). */
export interface CellRequestDetail extends CellRequest {
  eventos: CellRequestEvent[];
}

/** Payload de criação (CreateCellRequest). */
export interface CreateCellRequestInput {
  celula_id?: string | null;
  tipo: CellRequestType | string;
  payload_proposto?: Record<string, unknown> | null;
  motivo?: string | null;
}

/** Conflito (409) — já existe solicitação aberta conflitante (E13/6.8). */
export class CellRequestConflictError extends ApiError {
  constructor(message: string) {
    super(409, message);
    this.name = "CellRequestConflictError";
  }
}

/** A aprovação encontrou a ficha de liderança indisponível. */
export class CellRequestLeaderMissingError extends ApiError {
  constructor(message: string) {
    super(422, message);
    this.name = "CellRequestLeaderMissingError";
  }
}

/** Algumas recusas citam o nome interno do campo, da regra ou da situação; na tela fica só a frase. */
function inPlainWords(detail: string): string {
  if (detail.includes("em ajuste_solicitado")) {
    return "Esta solicitação não está mais devolvida para ajuste. Feche e veja a situação dela na lista.";
  }
  const text = detail.replace(/^[a-z]+((_[a-z]+)+|([A-Z][a-z]+)+): /, "").replace(/ \(segregação [\d.]+\)$/, "");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

async function detailOrFallback(res: Response, fallback: string): Promise<string> {
  const detail = await readDetail(res);
  return detail ? inPlainWords(detail) : fallback;
}

/**
 * Versão do pedido que está na tela de quem decide, com o texto que o servidor mandou
 * (uma data do navegador perderia os microssegundos). Se o pedido mudou, ele responde 409.
 */
function onScreenVersion(updatedAt?: string | null): { expected_updated_at?: string } {
  return updatedAt ? { expected_updated_at: updatedAt } : {};
}

/**
 * Cria uma solicitação. Nasce `aguardando` e NÃO altera o dado real. 409 se já
 * existir solicitação aberta conflitante do mesmo tipo/alvo (matriz E13/6.8).
 */
export async function createRequest(
  token: string,
  input: CreateCellRequestInput,
): Promise<CellRequest> {
  const res = await authedFetch(token, `/cell-requests`, {
    method: "POST",
    body: JSON.stringify({
      celula_id: input.celula_id,
      tipo: input.tipo,
      payload_proposto: input.payload_proposto ?? null,
      motivo: input.motivo ?? null,
    }),
  });
  if (res.status === 409) {
    let message = "Já existe uma solicitação aberta conflitante.";
    try {
      const body = (await res.json()) as { detail?: unknown };
      if (typeof body.detail === "string") message = body.detail;
      else if (isRecord(body.detail) && typeof body.detail.message === "string") {
        message = body.detail.message;
      }
    } catch {
      /* mantém default */
    }
    throw new CellRequestConflictError(message);
  }
  if (!res.ok) {
    throw new ApiError(res.status, await detailOrFallback(res, "Não foi possível criar a solicitação."));
  }
  return (await res.json()) as CellRequest;
}

/** Lista solicitações (líder: as suas; Central: da igreja), com filtro por status. */
export async function listRequests(
  token: string,
  statusFilter?: CellRequestStatus | string,
  page = 1,
  pageSize = 50,
): Promise<Page<CellRequest>> {
  const query = new URLSearchParams({
    page: String(page),
    pageSize: String(pageSize),
  });
  if (statusFilter) query.set("status", statusFilter);
  const res = await authedFetch(token, `/cell-requests?${query.toString()}`);
  if (!res.ok) {
    throw new ApiError(res.status, await detailOrFallback(res, "Não foi possível carregar as solicitações."));
  }
  return (await res.json()) as Page<CellRequest>;
}

/** Detalhe de uma solicitação + trilha de eventos. */
export async function getRequest(
  token: string,
  requestId: string,
): Promise<CellRequestDetail> {
  const res = await authedFetch(token, `/cell-requests/${requestId}`);
  if (!res.ok) {
    throw new ApiError(res.status, await detailOrFallback(res, "Não foi possível abrir a solicitação."));
  }
  return (await res.json()) as CellRequestDetail;
}

/** Reenvia (autor) uma solicitação em `ajuste_solicitado`, opcionalmente com novo payload. */
export async function resubmitRequest(
  token: string,
  requestId: string,
  payloadProposto?: Record<string, unknown> | null,
): Promise<CellRequest> {
  const res = await authedFetch(token, `/cell-requests/${requestId}/resubmit`, {
    method: "PUT",
    body: JSON.stringify({ payload_proposto: payloadProposto ?? null }),
  });
  if (!res.ok) {
    throw new ApiError(res.status, await detailOrFallback(res, "Não foi possível reenviar a solicitação."));
  }
  return (await res.json()) as CellRequest;
}

/** Cancela (autor) uma solicitação em `aguardando`/`ajuste_solicitado` (E12). */
export async function cancelRequest(
  token: string,
  requestId: string,
): Promise<CellRequest> {
  const res = await authedFetch(token, `/cell-requests/${requestId}/cancel`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  if (!res.ok) {
    throw new ApiError(res.status, await detailOrFallback(res, "Não foi possível cancelar a solicitação."));
  }
  return (await res.json()) as CellRequest;
}

/**
 * Aprova (Central) a solicitação sem editar o payload. Multiplicação exige
 * `idempotencyKey` (reprocessar a mesma chave não duplica).
 */
export async function approveRequest(
  token: string,
  requestId: string,
  idempotencyKey?: string,
  nomeacao?: { confirmar_execucao: boolean; versao_proposta: number },
  updatedAt?: string | null,
): Promise<CellRequest> {
  const res = await authedFetch(token, `/cell-requests/${requestId}/approve`, {
    method: "POST",
    body: JSON.stringify({ idempotency_key: idempotencyKey ?? null, ...nomeacao, ...onScreenVersion(updatedAt) }),
  });
  if (!res.ok) {
    const detail = await readDetail(res);
    const message = detail ? inPlainWords(detail) : "Não foi possível aprovar a solicitação.";
    if (res.status === 422 && detail === "liderId: pessoa não encontrada nesta igreja") {
      throw new CellRequestLeaderMissingError(message);
    }
    throw new ApiError(res.status, message);
  }
  return (await res.json()) as CellRequest;
}

/** Rejeita (Central) a solicitação; `observacaoCentral` é obrigatória (422 se ausente). */
export async function rejectRequest(
  token: string,
  requestId: string,
  observacaoCentral: string,
  updatedAt?: string | null,
): Promise<CellRequest> {
  const res = await authedFetch(token, `/cell-requests/${requestId}/reject`, {
    method: "POST",
    body: JSON.stringify({ observacao_central: observacaoCentral, ...onScreenVersion(updatedAt) }),
  });
  if (!res.ok) {
    throw new ApiError(res.status, await detailOrFallback(res, "Não foi possível rejeitar a solicitação."));
  }
  return (await res.json()) as CellRequest;
}

/** Pede ajuste (Central); `observacaoCentral` é obrigatória (422 se ausente). */
export async function requestAdjustment(
  token: string,
  requestId: string,
  observacaoCentral: string,
  updatedAt?: string | null,
): Promise<CellRequest> {
  const res = await authedFetch(
    token,
    `/cell-requests/${requestId}/request-adjustment`,
    {
      method: "POST",
      body: JSON.stringify({ observacao_central: observacaoCentral, ...onScreenVersion(updatedAt) }),
    },
  );
  if (!res.ok) {
    throw new ApiError(res.status, await detailOrFallback(res, "Não foi possível solicitar ajuste."));
  }
  return (await res.json()) as CellRequest;
}
