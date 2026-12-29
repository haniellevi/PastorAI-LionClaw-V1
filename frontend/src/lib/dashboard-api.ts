/**
 * Cliente da API do dashboard (sprint Frontend Dashboard / Fila de Trabalho).
 * Consome a fila de trabalho, ações diretas e pipeline do backend (sprints 004/005).
 *
 * Contratos (SPEC 3.2 / routers existentes):
 *   GET  /work-queue                      -> Page<WorkItem>
 *   POST /work-queue/{itemId}/action      -> { status, itemId, responsavelId }
 *   POST /work-queue/{itemId}/message     -> { status, messageId }
 *   POST /contacts/{id}/cell              -> ContactOut
 *   POST /pipeline/fonovisita             -> { status, itemId }
 *   GET  /team                            -> Page<TeamMember>
 *   GET  /cells                           -> Page<Cell>
 *
 * 401 em qualquer chamada sinaliza sessão expirada (redireciona para #login).
 * 409 em ação na fila carrega o estado real do item (tratamento de concorrência).
 */

import { SessionExpiredError } from "./api";
import type { Contact } from "./contacts-api";
import { AuthedResponseCache } from "./authed-response-cache";
import { fetchWithDeadline, waitForRequest } from "./request-with-deadline";

const API_BASE = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000").replace(/\/$/, "");
const responseCache = new AuthedResponseCache();
const inFlightReads = new Map<string, Promise<Response>>();
const legacyQueueUntil = new Map<string, number>();

/**
 * Somente leituras aquecidas pela navegação entram no cache. Manter uma lista
 * explícita evita alterar a semântica de telas administrativas, polling e
 * outros GETs que precisam refletir o servidor imediatamente.
 */
function cacheTtl(path: string): number {
  if (path.startsWith("/conversations?page=")) return 15_000;
  if (path.startsWith("/events?page=")) return 60_000;
  if (path.startsWith("/pipeline?") || path.startsWith("/pipeline/summary?")) return 30_000;
  if (path.startsWith("/work-queue?") || path.startsWith("/work-queue/snapshot?")) return 30_000;
  if (path.startsWith("/team/lookup?")) return 30_000;
  if (path.startsWith("/cells?")) return 30_000;
  if (path === "/dashboard/overview") return 30_000;
  return 0;
}

/** Invalida leituras recentes após refresh explícito, polling ou troca de sessão. */
export function clearAuthedResponseCache(token?: string, pathPrefixes?: string[]): void {
  responseCache.clear(token, pathPrefixes);
  if (!token) {
    inFlightReads.clear();
    legacyQueueUntil.clear();
    return;
  }
  const tokenPrefix = `${token}\u0000`;
  for (const key of inFlightReads.keys()) {
    if (!key.startsWith(tokenPrefix)) continue;
    const path = key.slice(tokenPrefix.length);
    if (pathPrefixes?.length && !pathPrefixes.some((prefix) => path.startsWith(prefix))) {
      continue;
    }
    // Não cancela a requisição já enviada, mas impede que um refresh explícito
    // espere por ela ou que seu finally remova uma requisição nova do mapa.
    inFlightReads.delete(key);
  }
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  /** Present only for the additive work queue consistency protocol. */
  revision?: string;
}

/** Tipos de item da fila pastoral (work_queue_items.tipo). */
export type WorkItemType =
  | "visitante"
  | "atendimento"
  | "relatorio"
  | "conectar_celula"
  | "fonovisita";

export interface WorkItem {
  id: string;
  tipo: string;
  titulo: string;
  contexto: string | null;
  status: string | null;
  pessoaId: string | null;
  /** Nome da pessoa da pendência. Ausente nos servidores que ainda não o mandam. */
  pessoaNome?: string | null;
  responsavelId: string | null;
  prioridade: number | null;
  /** Capacidade por item, resolvida no backend conforme a conversa atribuída. */
  canMessage: boolean;
  /** ISO-8601 ou null quando o item não tem prazo. */
  prazo: string | null;
}

export interface TeamMember {
  usuarioId: string;
  nome: string;
  email: string;
  status: string | null;
  papeis: string[];
  pessoaId: string | null;
  pessoaVinculo?: "ativa" | "sem_vinculo" | "pessoa_inativa";
}

export interface TeamPage extends Page<TeamMember> {
  sem_pessoa_ativa_coordenacao?: number;
}

export interface TeamLookupMember extends TeamMember {
  /** Tipos de item que este usuário pode receber, derivados no servidor. */
  tiposFila: string[];
}

export interface Cell {
  id: string;
  nome: string;
  liderId: string | null;
  ativo: boolean;
}

/** Visão geral do dashboard (#2): totais por tipo/etapa + KPIs, escopados por papel. */
export interface OverviewStats {
  /** "igreja" (admin/pastor/sênior) ou "celula" (líder de célula, só as suas). */
  scope: string;
  total: number;
  decisoesJesus: number;
  celulasAtivas: number;
  /** Líderes de célula DERIVADOS (celulas.lider_id em célula ativa). */
  lideresCelula: number;
  semInteresse: number;
  porTipo: Record<string, number>;
  porEtapa: Record<string, number>;
  /** Reuniões passadas sem relatório enviado. Ausente nos servidores que ainda não as contam. */
  relatoriosPendentes?: number;
}

export interface QueueActionResult {
  conviteId?: string;
  status: string;
  itemId: string;
  responsavelId: string | null;
}

/** Erro genérico de API (mensagem amigável já em pt-BR). */
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** Conflito de concorrência: item já assumido/resolvido por outro usuário. */
export class StaleItemError extends Error {
  readonly itemStatus: string | null;
  readonly responsavelId: string | null;
  constructor(message: string, itemStatus: string | null, responsavelId: string | null) {
    super(message);
    this.name = "StaleItemError";
    this.itemStatus = itemStatus;
    this.responsavelId = responsavelId;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function authedFetch(
  token: string,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  if (init?.signal?.aborted) throw init.signal.reason ?? new DOMException("Requisição cancelada.", "AbortError");
  const method = (init?.method ?? "GET").toUpperCase();
  const cacheMode = init?.cache;
  const cacheEnabled = process.env.NODE_ENV !== "test";
  const ttlMs = cacheTtl(path);
  const cacheable =
    cacheEnabled && ttlMs > 0 && method === "GET" && !init?.body && !init?.headers;

  if (cacheEnabled && method !== "GET") {
    // Uma mutação pode alterar qualquer leitura da tela atual. O cache é curto,
    // mas invalidar agora evita mostrar um snapshot antigo após salvar/excluir.
    clearAuthedResponseCache(token);
  }

  if (cacheable && cacheMode !== "reload" && cacheMode !== "no-store") {
    const cached = responseCache.get(token, path);
    if (cached) return cached;
  }

  let res: Response;
  try {
    const request = (shared = false) =>
      fetchWithDeadline(`${API_BASE}${path}`, {
        ...init,
        signal: shared ? undefined : init?.signal,
        headers: {
          ...(init?.body ? { "Content-Type": "application/json" } : {}),
          Authorization: `Bearer ${token}`,
          ...(init?.headers ?? {}),
        },
      });

    if (cacheable && cacheMode !== "no-store") {
      const key = `${token}\u0000${path}`;
      let pending = inFlightReads.get(key);
      if (!pending) {
        pending = request(true)
          .then(async (response) => {
            // Buffer through the total deadline before retaining a cache entry.
            // Cached bytes have no network/body deadline and remain reusable for their TTL.
            if (response.ok) {
              const body = await response.arrayBuffer();
              response = new Response([204, 205, 304].includes(response.status) ? null : body, {
                status: response.status, statusText: response.statusText, headers: response.headers,
              });
            }
            // Uma invalidação pode remover esta promessa e iniciar outra para
            // a mesma chave. Só a leitura ainda vigente pode repovoar o cache;
            // caso contrário, uma resposta antiga que termine por último
            // sobrescreveria o snapshot mais novo.
            if (inFlightReads.get(key) === pending) {
              responseCache.set(token, path, response, ttlMs);
            }
            return response;
          })
          .finally(() => {
            // Um refresh pode ter removido esta promessa e iniciado outra com
            // a mesma chave. A antiga nunca deve apagar a nova ao terminar.
            if (inFlightReads.get(key) === pending) inFlightReads.delete(key);
          });
        inFlightReads.set(key, pending);
      }
      // Cada consumidor recebe seu próprio body; o Response original fica só
      // como fonte das cópias e nunca é consumido diretamente.
      res = (await waitForRequest(pending, init?.signal)).clone();
    } else {
      res = await request();
    }
  } catch (error) {
    if (init?.signal?.aborted) throw init.signal.reason ?? error;
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new ApiError(408, "A requisição demorou demais. Tente novamente.");
    }
    throw new ApiError(0, "Falha de conexão. Verifique sua internet e tente novamente.");
  } finally {
    // A read started during a write may contain its pre-commit state. Invalidate
    // again after settlement, including uncertain network outcomes. Never retry writes.
    if (cacheEnabled && method !== "GET") clearAuthedResponseCache(token);
  }
  if (res.status === 401) {
    throw new SessionExpiredError();
  }
  return res;
}

/** Confirma no painel uma conversa iniciada no WhatsApp; autoridade vem da sessão. */
export async function confirmAgentIdentity(
  token: string,
  challenge: string,
  signal?: AbortSignal,
): Promise<{ status: "confirmed" }> {
  const res = await authedFetch(token, "/agent/identity-confirmations", {
    method: "POST",
    cache: "no-store",
    signal,
    body: JSON.stringify({ challenge }),
  });
  if (!res.ok) {
    const message = [400, 403, 409, 410, 422].includes(res.status)
      ? "Código inválido, expirado ou já usado. Solicite outro pelo WhatsApp."
      : [404, 405, 501].includes(res.status)
        ? "Confirmação de conversa indisponível nesta versão. Continue pelo WhatsApp e tente após a atualização."
        : res.status === 429
          ? "Muitas tentativas. Aguarde antes de solicitar outro código."
          : "Não foi possível confirmar a conversa. Verifique no WhatsApp antes de tentar novamente.";
    throw new ApiError(res.status, message);
  }
  try {
    const result: unknown = await res.json();
    if (isRecord(result) && result.status === "confirmed") {
      return { status: "confirmed" };
    }
  } catch {
    // Resposta inválida não confirma a conversa no cliente.
  }
  throw new ApiError(res.status, "Não foi possível confirmar a conversa.");
}

export async function readDetail(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { detail?: unknown };
    const detail = body.detail;
    if (typeof detail === "string") return detail;
    if (isRecord(detail) && typeof detail.message === "string") return detail.message;
  } catch {
    /* corpo não-JSON */
  }
  return null;
}

// ---------------------------------------------------------------------------
// Leitura
// ---------------------------------------------------------------------------
/**
 * Lê uma página isolada da fila. O dashboard usa a página 1 para liberar a
 * primeira dobra sem esperar a paginação completa; consumidores que precisam
 * do conjunto inteiro continuam usando `fetchWorkQueue`.
 */
export async function fetchWorkQueuePage(
  token: string,
  page = 1,
  pageSize = 100,
  options?: { revalidate?: boolean; revision?: string; hoje?: boolean },
): Promise<Page<WorkItem>> {
  const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (options?.revision) query.set("revision", options.revision);
  if (options?.hoje) query.set("hoje", "true");
  const preferSnapshot = Boolean(options?.revision) || (legacyQueueUntil.get(token) ?? 0) <= Date.now();
  let res = await authedFetch(token, `${preferSnapshot ? "/work-queue/snapshot" : "/work-queue"}?${query}`, options?.revalidate || options?.hoje ? { cache: "reload" } : undefined);
  if (preferSnapshot && res.status === 404 && !options?.revision) {
    if (legacyQueueUntil.size >= 64) legacyQueueUntil.delete(legacyQueueUntil.keys().next().value!);
    legacyQueueUntil.set(token, Date.now() + 60_000);
    res = await authedFetch(token, `/work-queue?${query}`, options?.revalidate || options?.hoje ? { cache: "reload" } : undefined);
  } else if (preferSnapshot && res.ok) {
    const result = await res.json() as Page<WorkItem>;
    if (typeof result.revision !== "string" || !/^[a-f0-9]{32}$/.test(result.revision) || (options?.revision && result.revision !== options.revision)) {
      throw new ApiError(502, "A fila não confirmou sua versão. Tente novamente.");
    }
    return result;
  }
  if (!res.ok) throw new ApiError(res.status, res.status === 409 ? "A fila mudou enquanto era carregada. Tente novamente." : "Não foi possível carregar a fila de trabalho.");
  return await res.json() as Page<WorkItem>;
}

export interface WorkQueueRemainder {
  /** Somente itens posteriores à primeira página, sem repetir IDs já vistos. */
  items: WorkItem[];
  /** Total do snapshot estável confirmado ao fim da paginação. */
  total: number;
  /**
   * Página 1 revalidada do mesmo snapshot. É opcional apenas para manter
   * compatibilidade com consumidores que simulam o contrato em testes.
   */
  firstPage?: Page<WorkItem>;
}

const WORK_QUEUE_SNAPSHOT_ATTEMPTS = 3;

interface WorkQueueSnapshot {
  firstPage: Page<WorkItem>;
  /** Todos os itens, deduplicados e na ordem observada entre as páginas. */
  items: WorkItem[];
  /** Totais coerentes entre páginas e quantidade única igual ao total. */
  complete: boolean;
}

/**
 * Coleta uma visão integral da fila. Quando `firstPage` não é fornecida, toda
 * a coleta ignora cache; isso permite comparar duas passagens completas e
 * detectar também trocas compensadas nas páginas posteriores.
 */
async function collectWorkQueueSnapshot(
  token: string,
  pageSize: number,
  initialFirstPage?: Page<WorkItem>,
  hoje = false,
): Promise<WorkQueueSnapshot> {
  const firstPage =
    initialFirstPage ??
    (await fetchWorkQueuePage(token, 1, pageSize, {
      revalidate: true, hoje,
    }));
  const seenIds = new Set<string>();
  const items: WorkItem[] = [];
  for (const item of firstPage.items) {
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    items.push(item);
  }

  let page = firstPage.page + 1;
  let pageRequests = 0;
  let totalsStayedStable = true;

  // Duas páginas extras toleram duplicatas transitórias, sem permitir que um
  // servidor instável repita páginas indefinidamente.
  const safePageSize = Math.max(1, firstPage.pageSize);
  const expectedRemainingPages = Math.max(
    0,
    Math.ceil(firstPage.total / safePageSize) - firstPage.page,
  );
  const maxPageRequests = Math.max(1, expectedRemainingPages + 2);
  while (seenIds.size < firstPage.total && pageRequests < maxPageRequests) {
    const chunk = await fetchWorkQueuePage(token, page, firstPage.pageSize, {
      revalidate: true,
      revision: firstPage.revision, hoje,
    });
    pageRequests += 1;
    if (chunk.total !== firstPage.total) totalsStayedStable = false;
    if (chunk.items.length === 0) break;

    for (const item of chunk.items) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      items.push(item);
    }
    page += 1;
  }

  return {
    firstPage,
    items,
    complete: totalsStayedStable && seenIds.size === firstPage.total,
  };
}

function sameWorkQueueSnapshot(
  left: WorkQueueSnapshot,
  right: WorkQueueSnapshot,
): boolean {
  if (
    !left.complete ||
    !right.complete ||
    left.firstPage.total !== right.firstPage.total ||
    left.items.length !== right.items.length
  ) {
    return false;
  }
  return left.items.every((item, index) => item.id === right.items[index]?.id);
}

/**
 * Completa uma primeira página já carregada. Separar as fases evita o waterfall
 * visual, preserva deduplicação por ID e mantém a função completa abaixo para
 * pré-carregamento e outros consumidores.
 */
export async function fetchRemainingWorkQueuePages(
  token: string,
  firstPage: Page<WorkItem>,
  hoje = false,
): Promise<WorkQueueRemainder> {
  if (firstPage.revision) {
    let current = firstPage;
    for (let attempt = 0; attempt < WORK_QUEUE_SNAPSHOT_ATTEMPTS; attempt += 1) {
      try {
        const snapshot = await collectWorkQueueSnapshot(token, current.pageSize, current, hoje);
        const verification = await fetchWorkQueuePage(token, 1, current.pageSize, { revalidate: true, hoje });
        if (!snapshot.complete || verification.revision !== current.revision) throw new ApiError(409, "A fila mudou.");
        const firstIds = new Set(current.items.map((item) => item.id));
        return { firstPage: current, items: snapshot.items.filter((item) => !firstIds.has(item.id)), total: current.total };
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 409) throw error;
        if (attempt + 1 < WORK_QUEUE_SNAPSHOT_ATTEMPTS) current = await fetchWorkQueuePage(token, 1, current.pageSize, { revalidate: true, hoje });
      }
    }
    throw new ApiError(409, "A fila mudou enquanto era carregada. A primeira página permanece disponível; tente novamente para confirmar todas as ações.");
  }

  let snapshot = await collectWorkQueueSnapshot(
    token,
    firstPage.pageSize,
    firstPage,
    hoje,
  );

  for (let attempt = 0; attempt < WORK_QUEUE_SNAPSHOT_ATTEMPTS; attempt += 1) {
    const verification = await collectWorkQueueSnapshot(token, firstPage.pageSize, undefined, hoje);
    if (sameWorkQueueSnapshot(snapshot, verification)) {
      const firstPageIds = new Set(
        verification.firstPage.items.map((item) => item.id),
      );
      return {
        firstPage: verification.firstPage,
        items: verification.items.filter((item) => !firstPageIds.has(item.id)),
        total: verification.firstPage.total,
      };
    }
    snapshot = verification;
  }

  throw new ApiError(
    409,
    "A fila mudou enquanto era carregada. A primeira página permanece disponível; tente novamente para confirmar todas as ações.",
  );
}

export async function fetchWorkQueue(token: string, pageSize = 100): Promise<Page<WorkItem>> {
  const firstPage = await fetchWorkQueuePage(token, 1, pageSize);
  if (firstPage.items.length >= firstPage.total) return firstPage;

  const remainder = await fetchRemainingWorkQueuePages(token, firstPage);
  const stableFirstPage = remainder.firstPage ?? firstPage;
  const seenIds = new Set<string>();
  const items = [...stableFirstPage.items, ...remainder.items].filter((item) => {
    if (seenIds.has(item.id)) return false;
    seenIds.add(item.id);
    return true;
  });
  return {
    items,
    page: 1,
    pageSize: stableFirstPage.pageSize,
    total: remainder.total,
  };
}

export async function fetchTeam(token: string, pageSize = 100): Promise<TeamPage> {
  const items: TeamMember[] = [];
  let page = 1;
  let total = 0;
  let semPessoaAtivaCoordenacao: number | undefined;

  do {
    const res = await authedFetch(token, `/team?page=${page}&pageSize=${pageSize}`);
    if (!res.ok) {
      throw new ApiError(res.status, "Não foi possível carregar a equipe.");
    }
    const chunk = (await res.json()) as TeamPage;
    total = chunk.total;
    if (chunk.sem_pessoa_ativa_coordenacao !== undefined) {
      semPessoaAtivaCoordenacao = chunk.sem_pessoa_ativa_coordenacao;
    }
    items.push(...chunk.items);
    if (chunk.items.length === 0 && items.length < total) throw new ApiError(502, "A lista da equipe está incompleta. Tente novamente.");
    page += 1;
  } while (items.length < total);

  return {
    items,
    page: 1,
    pageSize,
    total,
    ...(semPessoaAtivaCoordenacao !== undefined
      ? { sem_pessoa_ativa_coordenacao: semPessoaAtivaCoordenacao }
      : {}),
  };
}

/**
 * Busca ENXUTA de destinos elegíveis (id, nome, papéis, tipos de fila; e-mail
 * vazio) para o seletor de atribuição. O backend a restringe aos mesmos papéis
 * que podem atribuir a fila; os demais papéis não devem chamar este endpoint.
 * A lista completa com e-mail (GET /team) mantém seu contrato administrativo.
 */
export async function fetchTeamLookup(
  token: string,
  pageSize = 200,
): Promise<Page<TeamLookupMember>> {
  const items: TeamLookupMember[] = [];
  let page = 1;
  let total = 0;

  do {
    const res = await authedFetch(
      token,
      `/team/lookup?page=${page}&pageSize=${pageSize}`,
    );
    if (!res.ok) {
      throw new ApiError(res.status, "Não foi possível carregar a equipe.");
    }
    const chunk = (await res.json()) as Page<TeamLookupMember>;
    total = chunk.total;
    items.push(...chunk.items);
    if (chunk.items.length === 0 && items.length < total) throw new ApiError(502, "A lista da equipe está incompleta. Tente novamente.");
    page += 1;
  } while (items.length < total);

  return { items, page: 1, pageSize, total };
}

export async function fetchOverview(token: string): Promise<OverviewStats> {
  const res = await authedFetch(token, `/dashboard/overview`);
  if (!res.ok) {
    throw new ApiError(res.status, "Não foi possível carregar a visão geral.");
  }
  return (await res.json()) as OverviewStats;
}

export async function fetchCells(token: string, pageSize = 100): Promise<Page<Cell>> {
  const items: Cell[] = [];
  let page = 1;
  let total = 0;

  do {
    const res = await authedFetch(token, `/cells?page=${page}&pageSize=${pageSize}`);
    if (!res.ok) {
      throw new ApiError(res.status, "Não foi possível carregar as células.");
    }
    const chunk = (await res.json()) as Page<Cell>;
    total = chunk.total;
    items.push(...chunk.items);
    if (chunk.items.length === 0 && items.length < total) throw new ApiError(502, "A lista da equipe está incompleta. Tente novamente.");
    page += 1;
  } while (items.length < total);

  return { items, page: 1, pageSize, total };
}

// ---------------------------------------------------------------------------
// Ações
// ---------------------------------------------------------------------------
/** Recusa padrão do servidor (422 em lista), pelo campo que ele não aceitou. */
const QUEUE_FIELD_REFUSALS: Record<string, string> = {
  mensagem: "Escreva em até 500 letras.",
  // O servidor anterior só conhece assumir e atribuir.
  action:
    "Concluir ainda não está disponível nesta versão do servidor. Nada foi gravado: a pendência continua aberta.",
};

function queueRefusal(detail: unknown): string | null {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    const loc: unknown = isRecord(detail[0]) ? detail[0].loc : null;
    return Array.isArray(loc) ? QUEUE_FIELD_REFUSALS[String(loc.at(-1))] ?? null : null;
  }
  return isRecord(detail) && typeof detail.message === "string" ? detail.message : null;
}

async function postQueueAction(
  token: string,
  itemId: string,
  body: Record<string, unknown>,
  fallback: string,
): Promise<QueueActionResult> {
  const res = await authedFetch(token, `/work-queue/${itemId}/action`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  if (res.ok) return (await res.json()) as QueueActionResult;

  let detail: unknown = null;
  try {
    detail = ((await res.json()) as { detail?: unknown }).detail;
  } catch {
    /* corpo não-JSON */
  }
  const message = queueRefusal(detail);

  // 409 em texto é só "tente de novo": o item continua como estava. Os demais
  // trazem o estado real de quem chegou antes.
  if (res.status === 409 && typeof detail !== "string") {
    const state = isRecord(detail) ? detail : {};
    throw new StaleItemError(
      message ?? "Item já tratado por outro usuário.",
      typeof state.status === "string" ? state.status : null,
      typeof state.responsavelId === "string" ? state.responsavelId : null,
    );
  }
  throw new ApiError(res.status, message ?? fallback);
}

export async function queueAction(
  token: string,
  itemId: string,
  action: "assume" | "assign",
  responsavelId?: string,
): Promise<QueueActionResult> {
  return postQueueAction(
    token,
    itemId,
    { action, responsavelId: responsavelId ?? null },
    "Não foi possível executar a ação.",
  );
}

/** Conclui a pendência. `mensagem` (até 500 letras) fica anotada só para a equipe. */
export async function resolveQueueItem(
  token: string,
  itemId: string,
  mensagem: string,
): Promise<QueueActionResult> {
  return postQueueAction(
    token,
    itemId,
    { action: "resolve", mensagem },
    "Não foi possível concluir a pendência.",
  );
}

export async function sendInternalMessage(
  token: string,
  itemId: string,
  mensagem: string,
): Promise<{ status: string; messageId: string }> {
  const res = await authedFetch(token, `/work-queue/${itemId}/message`, {
    method: "POST",
    body: JSON.stringify({ mensagem }),
  });
  if (!res.ok) {
    const detail = await readDetail(res);
    throw new ApiError(res.status, detail ?? "Não foi possível registrar a anotação.");
  }
  return (await res.json()) as { status: string; messageId: string };
}

class CellLinkChangedError extends ApiError {
  readonly code = "cell_link_changed";
  constructor() {
    super(409, "O vínculo desta pessoa mudou.");
  }
}

export class UncertainCellLinkError extends Error {}

export async function linkCell(
  token: string,
  contactId: string,
  celulaId: string,
): Promise<Contact> {
  const res = await authedFetch(token, `/contacts/${contactId}/cell`, {
    method: "POST",
    body: JSON.stringify({ celulaId }),
  });
  if (res.status === 409) {
    const body: unknown = await res.clone().json().catch(() => null);
    if (isRecord(body) && isRecord(body.detail) && body.detail.error === "cell_link_changed") {
      throw new CellLinkChangedError();
    }
  }
  if (!res.ok) {
    const detail = await readDetail(res);
    throw new ApiError(res.status, detail ?? "Não foi possível conectar à célula.");
  }
  const contact: unknown = await res.json().catch(() => null);
  if (!isRecord(contact) || contact.id !== contactId || contact.celulaId !== celulaId) {
    throw new UncertainCellLinkError("Não foi possível confirmar o resultado do vínculo.");
  }
  return contact as unknown as Contact;
}

export async function queueFonovisita(
  token: string,
  pessoaId: string,
  contexto?: string,
): Promise<{ status: string; itemId: string }> {
  const res = await authedFetch(token, `/pipeline/fonovisita`, {
    method: "POST",
    body: JSON.stringify({ pessoaId, contexto: contexto ?? null }),
  });
  if (!res.ok) {
    const detail = await readDetail(res);
    throw new ApiError(res.status, detail ?? "Não foi possível agendar a fonovisita.");
  }
  return (await res.json()) as { status: string; itemId: string };
}
