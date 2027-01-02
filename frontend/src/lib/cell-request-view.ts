/**
 * Pedido de célula em palavras, para quem pede e para quem decide: o tipo, as pessoas
 * citadas e a proposta. Nenhum código chega à tela: sem o nome, o texto diz que ele falta.
 */
import type { PillTone } from "@/components/dashboard/StatusPill";
import type { CellRequest } from "./cell-requests-api";
import { formatLongDate } from "./events-api";

const TYPE_LABELS: Record<string, string> = {
  alterar_dia: "Alterar dia",
  alterar_horario: "Alterar horário",
  alterar_endereco: "Alterar endereço",
  alterar_anfitriao: "Alterar anfitrião",
  alterar_auxiliar: "Alterar auxiliar",
  transferir_membro: "Transferir membro",
  remover_membro: "Remover membro",
  multiplicacao: "Multiplicação",
  nomear_lider: "Nomeação de líder",
  abrir_celula: "Abertura de célula",
};

export function requestTypeLabel(tipo: string): string {
  return TYPE_LABELS[tipo] ?? "Solicitação";
}

const STATUS_META: Record<string, { label: string; tone: PillTone }> = {
  aguardando: { label: "Aguardando", tone: "warn" },
  ajuste_solicitado: { label: "Ajuste solicitado", tone: "accent" },
  aprovada: { label: "Aprovada", tone: "ok" },
  rejeitada: { label: "Rejeitada", tone: "danger" },
  cancelada: { label: "Cancelada", tone: "muted" },
};

export function requestStatusMeta(status: string): { label: string; tone: PillTone } {
  return STATUS_META[status] ?? { label: status, tone: "muted" };
}

const NO_NAME = "Nome não disponível";

/**
 * Quem o pedido cita e não está na célula de hoje. O servidor só manda ao líder o
 * nome de quem ele já vê em Contatos.
 */
export function outsiderLabel(names: CellRequest["nomes_citados"], id: string): string {
  return `${names?.[id] ?? NO_NAME} (fora da célula)`;
}

type Kind = "text" | "date" | "name" | "names";

/** Campos da proposta na ordem de leitura. O que não está aqui é controle interno do servidor. */
const FIELDS: ReadonlyArray<readonly [key: string, label: string, kind: Kind]> = [
  ["nome_nova_celula", "Nome da nova célula", "text"],
  ["nome", "Nome da célula", "text"],
  ["cobertura_espiritual", "Cobertura espiritual", "text"],
  ["novo_lider_id", "Novo líder", "name"],
  ["pessoa_id", "Membro", "name"],
  ["celula_destino_id", "Célula de destino", "name"],
  ["membros_transferidos_ids", "Membros que vão para a nova célula", "names"],
  ["dia_reuniao", "Dia da reunião", "text"],
  ["horario", "Horário", "text"],
  ["endereco", "Endereço", "text"],
  ["bairro", "Bairro", "text"],
  ["anfitriao_id", "Anfitrião", "name"],
  ["auxiliar_id", "Auxiliar", "name"],
  ["data_prevista", "Data prevista", "date"],
  ["descendencia", "Descendência", "text"],
  ["motivo", "Motivo", "text"],
];

function inWords(value: unknown, kind: Kind, names: Record<string, string>): string | null {
  if (kind === "names") {
    const ids: unknown[] = Array.isArray(value) ? value : [];
    const known = ids.flatMap((id) => names[String(id)] ?? []);
    const missing = ids.length - known.length;
    if (missing > 0) known.push(`${missing} ${missing === 1 ? "pessoa" : "pessoas"} sem nome disponível`);
    return known.join(", ") || null;
  }
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return null;
  if (kind === "name") return names[text] ?? NO_NAME;
  return kind === "date" ? formatLongDate(text) : text;
}

export interface ProposalRow {
  label: string;
  /** Como está hoje, só quando o pedido traz esse dado. */
  before: string | null;
  after: string;
}

/** A proposta, campo a campo, sem os campos vazios. */
export function proposalRows(request: CellRequest): ProposalRow[] {
  const names = { ...request.nomes_citados };
  if (request.candidato_id && request.candidato_nome) names[request.candidato_id] = request.candidato_nome;
  return FIELDS.flatMap(([key, label, kind]) => {
    const after = inWords(request.payload_proposto?.[key], kind, names);
    // Pedidos antigos de membro guardam o mesmo motivo nos dois lugares.
    if (after === null || (key === "motivo" && after === request.motivo)) return [];
    return { label, before: inWords(request.payload_atual?.[key], kind, names), after };
  });
}

/** Pessoas que o pedido cita. A célula de destino também vem em `nomes_citados`, mas não é pessoa. */
export function citedPeople(request: CellRequest): string[] {
  return Object.entries(request.nomes_citados ?? {})
    .filter(([id]) => id !== request.payload_proposto?.celula_destino_id)
    .map(([, name]) => name);
}

/** Pedidos que o líder não refaz (`hasForm`, em MyRequestsList): devolver para ajuste não resolve. */
const NOT_ADJUSTABLE = new Set(["transferir_membro", "remover_membro"]);

const ORIGIN_CHANGED = "A liderança ou a célula de origem mudou desde a solicitação";
export const MULTIPLICATION_LEADER_MISSING = "Não foi possível encontrar a ficha de quem vai liderar a nova célula.";
const OTHER_PERSON = "Toque em Pedir ajuste para o líder escolher outra pessoa.";

/**
 * Motivos de recusa que mudam de texto ou pedem uma saída, na frase de quem decide. Chegam
 * de `cell-requests-api` já sem o nome do campo; os que não estão aqui aparecem como vieram.
 */
const REFUSALS: Record<string, { text?: string; wayOut?: string }> = {
  [ORIGIN_CHANGED]: {
    text: "A célula trocou de líder ou foi desativada depois deste pedido.",
    wayOut: "Rejeite este pedido. Um novo pedido exige uma célula ativa e deve ser feito pelo líder atual.",
  },
  "A célula de destino está inativa": {
    text: "A célula de destino está desativada. Rejeite este pedido. Se a mudança ainda valer, transfira a pessoa em Gerenciar células.",
  },
  "A membresia atual não corresponde mais à célula de origem": {
    text: "A pessoa não está mais na célula de origem deste pedido. Rejeite este pedido.",
  },
  "Pessoa arquivada não pode receber novos vínculos ministeriais.": {
    text: "Uma pessoa deste pedido está com a ficha arquivada.",
    wayOut: OTHER_PERSON,
  },
  "Pessoa que lidera uma célula ativa não pode ser adicionada como membro.": {
    text: "Uma pessoa deste pedido já lidera uma célula e não pode entrar em outra como membro.",
    wayOut: OTHER_PERSON,
  },
  "Pastor não pode ser membro de célula.": { wayOut: OTHER_PERSON },
  "O líder da célula não pode ser membro da própria célula.": { wayOut: OTHER_PERSON },
  "O número conectado ao WhatsApp da igreja não pode participar de célula.": { wayOut: OTHER_PERSON },
  [MULTIPLICATION_LEADER_MISSING]: { wayOut: OTHER_PERSON },
  "Pessoa já lidera uma célula ativa": { text: "Quem vai liderar a célula nova já lidera outra.", wayOut: OTHER_PERSON },
  "Pessoa arquivada não pode liderar célula": {
    text: "Quem vai liderar a célula nova está com a ficha arquivada.",
    wayOut: OTHER_PERSON,
  },
  "A liderança exige exatamente um acesso ativo da pessoa nesta igreja": {
    text: "Quem vai liderar precisa ter um acesso ativo ao painel, e só um. O administrador confere em Membros da Igreja. Depois, aprove de novo.",
  },
};

/** O líder consegue corrigir e reenviar? Se não, a tela não oferece "Pedir ajuste". */
export function canBeAdjusted(tipo: string, refusal: string | null): boolean {
  return !NOT_ADJUSTABLE.has(tipo) && refusal !== ORIGIN_CHANGED;
}

/** Por que o servidor recusou a decisão e o que a Central faz agora. */
export function refusalText(tipo: string, message: string, allowsAdjustment = canBeAdjusted(tipo, message)): string {
  const { text = message, wayOut } = REFUSALS[message] ?? {};
  // Marca de código no texto: ele foi escrito para o sistema, não para quem decide.
  if (/[<>{}_]/.test(text)) return "A decisão não foi aceita, e nada mudou. Se acontecer de novo, fale com o suporte.";
  return wayOut ? `${text} ${wayOut === OTHER_PERSON && !allowsAdjustment ? "Rejeite este pedido." : wayOut}` : text;
}
