/**
 * Pedido de célula em palavras, para quem pede e para quem decide: o tipo, as pessoas
 * citadas e a proposta. Nenhum código chega à tela: sem o nome, o texto diz que ele falta.
 */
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
