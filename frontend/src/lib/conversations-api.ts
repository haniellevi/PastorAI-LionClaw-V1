/**
 * Cliente da API de conversas do inbox (sprint Frontend Inbox & Conexão WhatsApp).
 * Consome conversas e handoff IA/humano do backend (sprint-006).
 *
 * Contratos (SPEC 3.2 / app/routers/conversations.py):
 *   GET  /conversations                    -> Page<ConversationOut>
 *   POST /conversations/{id}/handoff {to}  -> { estado, assumidoPor }
 *
 * Acesso (US-11/#5): admin (implícito) e pastor têm visão da lista; líder
 * G12/consolidação/célula e operador são "responsáveis" (acessam, mas veem só as
 * conversas atribuídas a eles). Membro nunca acessa: recebe 403 no backend e o
 * gate de papel no front evita a chamada e exibe o bloqueio de acesso.
 *
 * Concorrência no handoff (US-12): se outro humano já assumiu, a API responde
 * 409 carregando o `assumidoPor` real para a UI refletir quem detém a conversa.
 */

import { SessionExpiredError } from "./api";
import { ApiError, authedFetch, isRecord, readDetail, type Page } from "./dashboard-api";
import { isInboxEligibleRole } from "./permissions";
import type { Role } from "./roles";

export type { Page };

/** Limite espelhado pelo backend; evita alocar uma string base64 ainda maior. */
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024;

/** Estado da máquina de handoff (conversation_estado). */
export type ConversationEstado = "ia" | "humano" | "aguardando";

export interface Conversation {
  id: string;
  telefone: string;
  pessoaId: string | null;
  nome: string | null;
  estado: ConversationEstado | null;
  ultimaMensagem: string | null;
  naoLidas: number;
  assumidoPor: string | null;
  /** Nome de quem assumiu o atendimento (humano). null quando IA/aguardando. */
  assumidoPorNome: string | null;
  assumidoEm: string | null;
  esperaDesde: string | null;
  atualizadoEm: string | null;
  /** Tipo da pessoa vinculada (marca discreta no chat). null sem cadastro. */
  tipo: string | null;
  /** CSIM (sem interesse ministerial) da pessoa vinculada. */
  semInteresse: boolean;
  /**
   * Indicador opcional do backend (CAP-13/CAP-27) informando se o envio manual
   * está bloqueado por falta de consentimento confirmado ou opt-out.
   */
  envioBloqueado?: boolean;
}

/** Tipo do conteúdo de uma mensagem (Etapa 2 — mídia). */
export type ChatMessageTipo = "texto" | "imagem" | "arquivo" | "audio";

/** Uma mensagem do histórico da conversa (GET /conversations/{id}/messages). */
export interface ChatMessage {
  id: string;
  /** Client-only state while private URLs are read after the text window. */
  mediaPending?: boolean;
  direcao: "in" | "out";
  autor: "contato" | "ia" | "humano";
  /** Nome de quem respondeu (humano). null para IA/contato. */
  autorNome: string | null;
  tipo: ChatMessageTipo;
  texto: string | null;
  /** URL assinada de curta duração para a mídia (imagem/arquivo/áudio). */
  mediaUrl: string | null;
  mediaMime: string | null;
  mediaNome: string | null;
  criadoEm: string;
}

/** Contrato neutro da #515; nunca inferir acesso pastoral pelo papel no cliente. */
export const PASTORAL_PROTECTED = "Mensagem pastoral protegida";
export const isPastoralProtected = (message: Pick<ChatMessage, "texto">): boolean =>
  message.texto === PASTORAL_PROTECTED;

/**
 * Anotação da fila de trabalho: o servidor grava "Nome [Papel]: texto" como saída
 * humana sem nome de autor e não envia nada. Mensagem do celular da igreja chega
 * com os mesmos campos; só o formato do texto, com estes papéis, diferencia as duas.
 */
const INTERNAL_NOTE =
  /^.+ \[(?:Admin|Pastor|Líder G12|Líder de Consolidação|Líder de Célula|Líder de Multiplicação|Membro)\]: /;
/** A lista de conversas só recebe o texto da última mensagem. */
export const isInternalNoteText = (texto: string | null): boolean => INTERNAL_NOTE.test(texto ?? "");
export const isInternalNote = (message: Pick<ChatMessage, "autor" | "autorNome" | "tipo" | "texto">): boolean =>
  message.autor === "humano" && !message.autorNome && message.tipo === "texto" && isInternalNoteText(message.texto);

/** Descarta também metadados antigos antes de guardar o DTO no estado. */
export function safeInboxMessage(message: ChatMessage): ChatMessage {
  if (!isPastoralProtected(message)) return message;
  return {
    id: message.id, direcao: message.direcao, autor: message.autor,
    autorNome: null, tipo: "texto", texto: PASTORAL_PROTECTED,
    mediaUrl: null, mediaMime: null, mediaNome: null, criadoEm: message.criadoEm,
  };
}

export const DELETION_LAYERS = ["mensagens", "midias", "transcricoes", "resumos", "checkpoints", "vetores", "logs_agente", "envios"] as const;

export interface PrivateDeletionReceipt {
  id: string;
  estado: "pendente" | "pendente_envio" | "concluido";
  camadas: Record<string, { encontradas: number; apagadas: number; pendentes: number; falhas: number }>;
}

export function readDeletionReceipt(value: unknown): PrivateDeletionReceipt {
  if (!isRecord(value) || typeof value.id !== "string" ||
      !["pendente", "pendente_envio", "concluido"].includes(String(value.estado)) || !isRecord(value.camadas)) {
    throw new ApiError(502, "Recibo de exclusão inválido.");
  }
  const camadas: PrivateDeletionReceipt["camadas"] = Object.create(null);
  for (const [layer, row] of Object.entries(value.camadas)) {
    if (!isRecord(row)) throw new ApiError(502, "Recibo de exclusão inválido.");
    const counts = { encontradas: row.encontradas, apagadas: row.apagadas, pendentes: row.pendentes, falhas: row.falhas };
    if (!Object.values(counts).every(n => typeof n === "number" && Number.isInteger(n) && n >= 0)) throw new ApiError(502, "Recibo de exclusão inválido.");
    camadas[layer] = counts as PrivateDeletionReceipt["camadas"][string];
  }
  return { id: value.id, estado: value.estado as PrivateDeletionReceipt["estado"], camadas };
}

export interface HandoffResult {
  estado: string;
  assumidoPor: string | null;
}

/**
 * Papéis com acesso ao inbox (US-11/#5/B3). Espelha INBOX_ROLES do backend
 * (app/domain/conversations.py): admin passa implicitamente; pastor tem visão
 * da lista; líder G12/consolidação/célula e operador são "responsáveis" (veem
 * só as conversas transferidas a eles). Membro e líder de multiplicação nunca acessam.
 */
/** True se o conjunto de papéis acumulados pode abrir o inbox (US-11). */
export function canAccessInbox(roles: readonly Role[]): boolean {
  if (roles.includes("admin")) return true;
  return roles.some((r) => isInboxEligibleRole(r));
}

/** Conflito de concorrência: conversa já assumida por outro usuário (US-12). */
export class ConversationConflictError extends Error {
  readonly estado: string | null;
  readonly assumidoPor: string | null;
  constructor(message: string, estado: string | null, assumidoPor: string | null) {
    super(message);
    this.name = "ConversationConflictError";
    this.estado = estado;
    this.assumidoPor = assumidoPor;
  }
}

// ---------------------------------------------------------------------------
// Leitura
// ---------------------------------------------------------------------------
export async function fetchConversations(
  token: string,
  pageSize = 100,
  signal?: AbortSignal,
  page = 1,
): Promise<Page<Conversation>> {
  const res = await authedFetch(token, `/conversations?page=${page}&pageSize=${pageSize}`, { signal, cache: "no-store" });
  if (res.status === 403) {
    throw new ApiError(403, "Acesso restrito ao inbox.");
  }
  if (!res.ok) {
    throw new ApiError(res.status, "Não foi possível carregar as conversas.");
  }
  return (await res.json()) as Page<Conversation>;
}

export interface InboxAgentStatus {
  respostaManualDisponivel?: boolean;
  configured: boolean;
  ativo: boolean;
  pausedByChurch: boolean;
}

/** Estado global mínimo do agente, sem expor prompt, ferramentas ou credencial. */
export async function fetchInboxAgentStatus(
  token: string,
  signal?: AbortSignal,
): Promise<InboxAgentStatus> {
  const res = await authedFetch(token, "/conversations/agent-status?include_manual_reply=true", { signal, cache: "no-store" });
  if (res.status === 403) {
    throw new ApiError(403, "Acesso restrito ao inbox.");
  }
  if (!res.ok) {
    throw new ApiError(res.status, "Não foi possível verificar o estado do agente.");
  }
  return (await res.json()) as InboxAgentStatus;
}

/** Histórico completo da conversa, mais antigas primeiro (US-13). */
export async function fetchMessages(
  token: string,
  conversationId: string,
  pageSize = 200,
  signal?: AbortSignal,
): Promise<ChatMessage[]> {
  const res = await authedFetch(
    token,
    `/conversations/${conversationId}/messages?page=1&pageSize=${pageSize}`,
    { signal, cache: "no-store" },
  );
  if (res.status === 403) {
    throw new ApiError(403, "Acesso restrito ao inbox.");
  }
  if (!res.ok) {
    throw new ApiError(res.status, "Não foi possível carregar as mensagens.");
  }
  const page = (await res.json()) as Page<ChatMessage>;
  return page.items.map(safeInboxMessage);
}

// ---------------------------------------------------------------------------
// Handoff IA ⇄ humano
// ---------------------------------------------------------------------------
export async function handoffConversation(
  token: string,
  conversationId: string,
  to: "human" | "ia",
): Promise<HandoffResult> {
  const res = await authedFetch(token, `/conversations/${conversationId}/handoff`, {
    method: "POST",
    body: JSON.stringify({ to }),
  });

  if (res.status === 409) {
    let message = "Conversa já foi assumida por outro usuário.";
    let estado: string | null = null;
    let assumidoPor: string | null = null;
    try {
      const body = (await res.json()) as { detail?: unknown };
      const detail = body.detail;
      if (isRecord(detail)) {
        if (typeof detail.message === "string") message = detail.message;
        if (typeof detail.estado === "string") estado = detail.estado;
        if (typeof detail.assumidoPor === "string") assumidoPor = detail.assumidoPor;
      }
    } catch {
      /* mantém defaults */
    }
    throw new ConversationConflictError(message, estado, assumidoPor);
  }

  if (!res.ok) {
    const detail = await readDetail(res);
    throw new ApiError(res.status, detail ?? "Não foi possível alternar o atendimento.");
  }
  return (await res.json()) as HandoffResult;
}

// ---------------------------------------------------------------------------
// Envio de resposta humana (US-13) — despacha pelo número oficial (WhatsApp)
// ---------------------------------------------------------------------------
export async function sendMessage(
  token: string,
  conversationId: string,
  texto: string,
): Promise<void> {
  const res = await authedFetch(token, `/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify({ texto }),
  });
  if (!res.ok) {
    // 409: assuma o atendimento / WhatsApp offline. 502: falha na Evolution.
    const detail = await readDetail(res);
    throw new ApiError(res.status, detail ?? "Não foi possível enviar a resposta.");
  }
}

// ---------------------------------------------------------------------------
// Envio de mídia (Etapa 2) — imagem/arquivo pelo número oficial (WhatsApp)
// ---------------------------------------------------------------------------
/** Lê um File e devolve o base64 puro (sem o prefixo `data:...;base64,`). */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        reject(new Error("Falha ao ler o arquivo."));
        return;
      }
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error("Falha ao ler o arquivo."));
    reader.readAsDataURL(file);
  });
}

/**
 * Envia uma imagem/arquivo ao contato pelo número oficial (Etapa 2). O arquivo
 * é lido como base64 e enviado em JSON (sem multipart). Mesmas regras do envio
 * de texto: é preciso ter assumido o atendimento e o WhatsApp estar online.
 */
export async function sendMedia(
  token: string,
  conversationId: string,
  file: File,
  caption?: string,
): Promise<ChatMessage> {
  if (file.size > MAX_MEDIA_BYTES) {
    throw new ApiError(413, "Arquivo excede o limite de 16 MB.");
  }
  const base64 = await fileToBase64(file);
  const res = await authedFetch(token, `/conversations/${conversationId}/messages/media`, {
    method: "POST",
    body: JSON.stringify({
      mime: file.type || "application/octet-stream",
      base64,
      nome: file.name || null,
      caption: caption && caption.trim() ? caption.trim() : null,
    }),
  });
  if (!res.ok) {
    const detail = await readDetail(res);
    throw new ApiError(res.status, detail ?? "Não foi possível enviar a mídia.");
  }
  return (await res.json()) as ChatMessage;
}

// ---------------------------------------------------------------------------
// Exclusão de conversa (hard delete — admin)
// ---------------------------------------------------------------------------
/**
 * Exclui permanentemente uma conversa (mensagens + mídia). Ação destrutiva e
 * restrita ao admin no backend (403 caso contrário). Retorna recibo privado da #509;
 * limpeza externa pode continuar pendente após o commit. Servidor sem recibo
 * responde 204: a conversa foi apagada e o retorno é null.
 */
export async function deleteConversation(
  token: string,
  conversationId: string,
): Promise<PrivateDeletionReceipt | null> {
  const res = await authedFetch(token, `/conversations/${conversationId}`, {
    method: "DELETE",
  });
  if (!res.ok) {
    const detail = await readDetail(res);
    throw new ApiError(res.status, detail ?? "Não foi possível excluir a conversa.");
  }
  if (res.status === 204) return null;
  return readDeletionReceipt(await res.json());
}

/** Reconsulta apenas o recibo; não carrega mensagens nem mídia. */
export async function fetchConversationDeletionReceipt(token: string, conversationId: string): Promise<PrivateDeletionReceipt> {
  const res = await authedFetch(token, `/conversations/${conversationId}/deletion-receipt`, { cache: "no-store" });
  if (!res.ok) throw new ApiError(res.status, "Não foi possível atualizar o recibo.");
  return readDeletionReceipt(await res.json());
}

// ---------------------------------------------------------------------------
// Marcar como lida (zera o contador ao abrir a conversa)
// ---------------------------------------------------------------------------
export async function markConversationRead(
  token: string,
  conversationId: string,
): Promise<void> {
  const res = await authedFetch(token, `/conversations/${conversationId}/read`, {
    method: "POST",
  });
  if (!res.ok) {
    throw new ApiError(res.status, "Não foi possível marcar como lida.");
  }
}

// ---------------------------------------------------------------------------
// Transferir o atendimento para outro membro
// ---------------------------------------------------------------------------
export interface TransferResult {
  estado: string;
  assumidoPor: string | null;
  assumidoPorNome: string | null;
}

/** Destino ativo e tenant-safe que pode receber uma conversa do inbox. */
export interface InboxTransferTarget {
  usuarioId: string;
  nome: string;
  papeis: string[];
}

export async function fetchInboxTransferTargets(
  token: string,
  pageSize = 200,
): Promise<Page<InboxTransferTarget>> {
  const items: InboxTransferTarget[] = [];
  let page = 1;
  let total = 0;

  do {
    const res = await authedFetch(
      token,
      `/team/inbox-lookup?page=${page}&pageSize=${pageSize}`,
    );
    if (!res.ok) {
      const detail = await readDetail(res);
      throw new ApiError(
        res.status,
        detail ?? "Não foi possível carregar os responsáveis do inbox.",
      );
    }
    const chunk = (await res.json()) as Page<InboxTransferTarget>;
    total = chunk.total;
    items.push(...chunk.items);
    if (chunk.items.length === 0) break;
    page += 1;
  } while (items.length < total);

  return { items, page: 1, pageSize, total };
}

/**
 * Transfere o atendimento humano para outro usuário com acesso ao inbox. Admin
 * transfere qualquer conversa; o detentor atual transfere a que está atendendo
 * (409 caso contrário). 422 se o destino não tiver acesso ao inbox.
 */
export async function transferConversation(
  token: string,
  conversationId: string,
  toUserId: string,
): Promise<TransferResult> {
  const res = await authedFetch(token, `/conversations/${conversationId}/transfer`, {
    method: "POST",
    body: JSON.stringify({ toUserId }),
  });
  if (!res.ok) {
    const detail = await readDetail(res);
    throw new ApiError(res.status, detail ?? "Não foi possível transferir a conversa.");
  }
  return (await res.json()) as TransferResult;
}

// ---------------------------------------------------------------------------
// Foto de perfil do contato (Etapa 4) — best-effort, pode ser null
// ---------------------------------------------------------------------------
export async function fetchConversationPhoto(
  token: string,
  conversationId: string,
): Promise<string | null> {
  const res = await authedFetch(token, `/conversations/${conversationId}/photo`);
  if (!res.ok) return null;
  const body = (await res.json()) as { url?: string | null };
  return body.url ?? null;
}

export { ApiError, SessionExpiredError };

export interface MessageWindow extends Page<ChatMessage> {
  nextBefore?: string | null;
  nextAfter?: string | null;
  cursorSupported: boolean;
  rangeReconciled?: boolean;
}

/** Newest text window first; older deployments retain the established history contract. */
export async function fetchMessageWindow(
  token: string,
  conversationId: string,
  options: { before?: string; after?: string; legacy?: boolean } = {},
  signal?: AbortSignal,
): Promise<MessageWindow> {
  if (options.legacy) {
    const items = await fetchMessages(token,conversationId,200,signal);
    return {items,page:1,pageSize:200,total:items.length,cursorSupported:false};
  }
  const query = new URLSearchParams({ page: "1", pageSize: "50", includeMedia: "false" });
  if (options.before) query.set("before", options.before);
  else if (options.after) query.set("after", options.after);
  else query.set("latest", "true");
  const res = await authedFetch(token, `/conversations/${conversationId}/messages?${query}`, { signal, cache: "no-store" });
  if (!res.ok) throw new ApiError(res.status, "Não foi possível carregar as mensagens.");
  const page = await res.json() as Page<ChatMessage> & { nextBefore?: string | null; nextAfter?: string | null };
  const supported = "nextBefore" in page && "nextAfter" in page;
  if (supported && (!Array.isArray(page.items) || ![page.nextBefore,page.nextAfter].every(cursor => cursor === null || typeof cursor === "string"))) throw new ApiError(502,"A janela de mensagens recebida é inválida.");
  if (!supported) {
    const items = await fetchMessages(token, conversationId, 200, signal);
    return { items, page: 1, pageSize: 200, total: items.length, cursorSupported: false };
  }
  return { ...page, items: page.items.map(safeInboxMessage), cursorSupported: true };
}

export async function fetchMessageMediaUrls(token: string, conversationId: string, ids: string[], signal?: AbortSignal): Promise<Record<string, string>> {
  if (!ids.length) return {};
  const urls: Record<string,string> = {};
  const unique = [...new Set(ids)];
  for (let offset = 0; offset < unique.length; offset += 200) {
    const batch = unique.slice(offset,offset+200);
    const res = await authedFetch(token, `/conversations/${conversationId}/messages/media-urls?ids=${encodeURIComponent(batch.join(","))}`, {signal,cache:"no-store"});
    if (res.status === 404) return urls;
    if (!res.ok) throw new ApiError(res.status,"Não foi possível carregar a mídia.");
    const dto = await res.json() as {urls:Record<string,string>};
    Object.assign(urls,dto.urls);
  }
  return urls;
}


/** Reconcile mutable rows inside the range the person already loaded. */
export async function fetchLoadedMessageRange(token: string,conversationId: string,loaded: ChatMessage[],signal?: AbortSignal,completeHistory = false): Promise<MessageWindow> {
  const latest = await fetchMessageWindow(token,conversationId,{},signal);
  if (!latest.cursorSupported || !loaded.length) return latest;
  const oldest = loaded[0]!;
  const compare = (left: ChatMessage,right: ChatMessage) => (left.criadoEm ?? "").localeCompare(right.criadoEm ?? "") || left.id.localeCompare(right.id);
  const items = new Map(latest.items.map(item => [item.id,item]));
  let before = latest.nextBefore;
  const seenCursors = new Set<string>();
  const budget = Math.ceil(Math.max(latest.total,loaded.length) / 50) + 2;
  for (let request = 1; before && (completeHistory || !items.size || compare([...items.values()].sort(compare)[0]!,oldest) > 0); request += 1) {
    if (request >= budget || seenCursors.has(before)) throw new ApiError(502,"A conversa mudou enquanto era atualizada. Tente novamente.");
    seenCursors.add(before);
    const page = await fetchMessageWindow(token,conversationId,{before},signal);
    if (!page.cursorSupported) return page;
    if (!page.items.length && page.nextBefore) throw new ApiError(502,"A janela anterior está incompleta.");
    for (const item of page.items) items.set(item.id,item);
    before = page.nextBefore;
  }
  return {...latest,items:[...items.values()].sort(compare),nextBefore:before,rangeReconciled:true};
}
