/**
 * Formatação/derivações puras das conversas do inbox (sem I/O) — testável e
 * compartilhada entre a lista e a thread.
 */
import type { PillTone } from "@/components/dashboard/StatusPill";
import type { Conversation, ConversationEstado } from "@/lib/conversations-api";

export type AgentAvailability = "active" | "paused_by_church" | "unknown";

/** Estado visual: espera_desde indica fila enquanto não há responsável. */
export function effectiveEstado(c: Conversation): ConversationEstado {
  if (c.estado === "humano" && (c.assumidoPor || !c.esperaDesde)) return "humano";
  if (c.estado === "aguardando" || c.esperaDesde) return "aguardando";
  return "ia";
}

/** Pílula de status da conversa (tone + rótulo) por estado efetivo. */
export function estadoPill(estado: ConversationEstado): {
  tone: "ok" | "warn" | "accent";
  label: string;
} {
  if (estado === "humano") return { tone: "ok", label: "Em atendimento" };
  if (estado === "aguardando") return { tone: "warn", label: "Em espera" };
  // O servidor não diz quem está na lista da equipe, os únicos a quem a IA
  // responde: a etiqueta fala só do que se sabe, que ninguém assumiu.
  return { tone: "accent", label: "Sem atendente" };
}

/**
 * A IA está pausada para o contato marcado "sem interesse": o worker do backend
 * (backend/app/agent/runtime.py) suprime a resposta automática ANTES de qualquer
 * envio — inclusive para registros legados em que o estado da conversa ainda é
 * "ia". A UI só reflete essa verdade do backend; não é uma pausa só de front.
 * Não se aplica quando um humano já assumiu (aí o estado efetivo é "humano").
 */
export function iaPausadaSemInteresse(c: Conversation): boolean {
  return Boolean(c.semInteresse) && effectiveEstado(c) !== "humano";
}

/**
 * Pílula de status considerando "sem interesse" (IA pausada) além do handoff.
 * Um contato sem interesse NUNCA aparece como "Sem atendente": o atendimento
 * automático está suspenso no backend, então mostra "IA pausada". Um humano que
 * assumiu continua tendo prioridade ("Em atendimento").
 */
export function conversationPill(
  c: Conversation,
  agentAvailability: AgentAvailability = "active",
): { tone: PillTone; label: string } {
  const estado = effectiveEstado(c);
  if (iaPausadaSemInteresse(c)) return { tone: "muted", label: "IA pausada" };
  if (estado === "ia" && agentAvailability === "paused_by_church") {
    return { tone: "muted", label: "IA pausada pela igreja" };
  }
  if (estado === "ia" && agentAvailability === "unknown") {
    return { tone: "warn", label: "Estado da IA indisponível" };
  }
  return estadoPill(estado);
}

/**
 * Máscara parcial do telefone para privacidade (RNF): mantém o início e os
 * quatro últimos dígitos, ocultando o miolo.
 */
export function maskPhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 7) return raw;
  const head = digits.slice(0, digits.length > 11 ? 4 : 2);
  const tail = digits.slice(-4);
  return `+${head} •••• ${tail}`;
}

/** Avatar textual a partir do telefone (dois últimos dígitos). */
export function phoneAvatar(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  return digits.slice(-2) || "WA";
}

/**
 * Nome de exibição do contato: usa o nome real quando o contato está
 * cadastrado/vinculado; senão cai no telefone mascarado (privacidade).
 */
export function displayName(c: Conversation): string {
  const nome = c.nome?.trim();
  return nome ? nome : maskPhone(c.telefone);
}

const TIPO_SHORT: Record<string, string> = {
  contato: "Contato",
  visitante: "Visitante",
  discipulo: "Discípulo",
  membro: "Membro",
  lider: "Líder",
  pastor: "Pastor",
};

/**
 * Marca discreta de tipo exibida ao lado do nome no chat. CSIM tem prioridade
 * ("Fora da igreja"); sem cadastro/tipo retorna null (não mostra nada).
 */
export function tipoMarker(c: Conversation): { label: string; csim: boolean } | null {
  if (c.semInteresse) return { label: "Fora da igreja", csim: true };
  if (!c.tipo) return null;
  return { label: TIPO_SHORT[c.tipo] ?? c.tipo, csim: false };
}

/** Iniciais do nome para o avatar; sem nome, usa os dígitos do telefone. */
export function contactAvatar(c: Conversation): string {
  const nome = c.nome?.trim();
  if (!nome) return phoneAvatar(c.telefone);
  const parts = nome.split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? "";
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? "") : "";
  return (first + last).toUpperCase() || phoneAvatar(c.telefone);
}

const WEEKDAYS_PT = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"] as const;
const MONTHS_PT = [
  "Jan", "Fev", "Mar", "Abr", "Mai", "Jun",
  "Jul", "Ago", "Set", "Out", "Nov", "Dez",
] as const;

/**
 * Carimbo completo de uma mensagem, no formato "Ter, 16 Jun 2026, 09:07"
 * (dia da semana + dia + mês + ano + hora). Vazio quando a data é inválida.
 */
export function messageStamp(iso: string | null): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const d = new Date(ts);
  const wd = WEEKDAYS_PT[d.getDay()];
  const day = String(d.getDate()).padStart(2, "0");
  const mon = MONTHS_PT[d.getMonth()];
  const year = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${wd}, ${day} ${mon} ${year}, ${hh}:${mm}`;
}

/**
 * Horário curto (HH:MM) para o balão da mensagem — reduz o ruído visual do
 * carimbo completo (que vai para o `title`/tooltip). Mesma base de `messageStamp`
 * (hora local), sem alterar fuso. Vazio quando a data é inválida.
 */
export function messageTime(iso: string | null): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** Rótulo do autor da mensagem para a bolha (contato | ia | humano). */
export function authorLabel(autor: string): string {
  if (autor === "ia") return "IA";
  if (autor === "humano") return "Você";
  return "Contato";
}

/** Horário curto (HH:MM) ou "Ontem"/data para o carimbo da lista. */
export function shortTime(iso: string | null, now: number): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const date = new Date(ts);
  const today = new Date(now);
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate();
  if (sameDay) {
    return date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  }
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  if (isYesterday) return "Ontem";
  return date.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" });
}
