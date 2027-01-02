import { ApiError, authedFetch, readDetail, type Page } from "./dashboard-api";

export const PEDIDOS_INDISPONIVEIS = "Pedidos de liderança indisponíveis no momento.";

export interface PedidoLiderancaPendente {
  id: string;
  candidato: string | null;
  celula_id: string | null;
  celula_nome: string | null;
  nome: string | null;
  bairro: string | null;
  cobertura: string | null;
}

// A abertura tem nome próprio na proposta. Uma nomeação continua sendo
// nomeação se o servidor ocultar a identificação da célula de destino.
export function isLeadershipNomination(item: Pick<PedidoLiderancaPendente, "nome">): boolean {
  return item.nome == null;
}

export interface MeuPedidoLideranca extends PedidoLiderancaPendente {
  situacao: "aguardando" | "aprovada" | "rejeitada";
  criada_em: string;
  decidida_em: string | null;
  motivo_recusa: string | null;
}

export async function pedidoLideranca<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const response = await authedFetch(token, "/enviar/pedidos-lideranca" + path, { ...init, cache: "no-store" });
  if (!response.ok) {
    throw new ApiError(response.status, await readDetail(response) ?? "Não foi possível concluir o pedido.");
  }
  return response.json() as Promise<T>;
}

async function leituraLideranca(token: string, path: string, signal: AbortSignal): Promise<unknown> {
  const response = await authedFetch(token, "/enviar/pedidos-lideranca" + path, { cache: "no-store", signal });
  return response.status === 200 ? response.json() : null;
}

export async function capacidadeLideranca(
  token: string, permission: "solicitar" | "aprovar", signal: AbortSignal,
) {
  const result = await leituraLideranca(token, "/capacidade", signal);
  if (!result || typeof result !== "object"
    || !("solicitar" in result) || typeof result.solicitar !== "boolean"
    || !("aprovar" in result) || typeof result.aprovar !== "boolean") return null;
  return result[permission] === true ? true : null;
}

export async function meusPedidosLideranca(
  token: string, page: number, pageSize: number, signal: AbortSignal,
): Promise<Page<MeuPedidoLideranca> | null> {
  const result = await leituraLideranca(token, `/meus?page=${page}&pageSize=${pageSize}`, signal);
  if (!result || typeof result !== "object") return null;
  const data = result as Partial<Page<MeuPedidoLideranca>>;
  if (data.page !== page || data.pageSize !== pageSize || typeof data.total !== "number"
    || !Array.isArray(data.items) || !data.items.every(item =>
      item && typeof item.id === "string" && typeof item.criada_em === "string"
      && ["aguardando", "aprovada", "rejeitada"].includes(item.situacao)
      && [item.nome, item.bairro, item.cobertura, item.candidato, item.celula_nome, item.decidida_em, item.motivo_recusa]
        .every(value => value === null || typeof value === "string")
    )) return null;
  return data as Page<MeuPedidoLideranca>;
}
