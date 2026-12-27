export type Kind = "ver" | "corrigir" | "apagar";
export type State = "recebido" | "em_analise" | "concluido" | "recusado";

export interface Receipt {
  protocolo: string;
  tipo: Kind;
  estado: State;
  registrado_em: string;
  atualizado_em: string;
  nome?: string | null;
}

export class DataRequestAccessLost extends Error {}

export function dataRequests(base: string, token: string, signal: AbortSignal) {
  async function request<T>(path: string, method = "GET", body?: object): Promise<T> {
    const response = await fetch(`${base}/pedidos-dados${path}`, {
      method,
      signal,
      cache: "no-store",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    if (response.status === 401 || response.status === 403) throw new DataRequestAccessLost();
    if (!response.ok) throw new Error("Pedido indisponível");
    return response.json() as Promise<T>;
  }
  return {
    capability: () => request<{ disponivel: boolean; titular: boolean; admin: boolean }>("/capacidade"),
    create: (tipo: Kind) => request<Receipt>("", "POST", { tipo }),
    lookup: (protocol: string) => request<Receipt>(`/${encodeURIComponent(protocol)}`),
    list: (offset: number) => request<Receipt[]>(`/admin?inicio=${offset}`),
    update: (protocol: string, estado: State) =>
      request<Receipt>(`/admin/${encodeURIComponent(protocol)}`, "PATCH", { estado }),
  };
}
