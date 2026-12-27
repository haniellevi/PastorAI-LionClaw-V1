/**
 * Cliente da API de descendências (#g12 — organograma da Visão G12).
 * Consome o endpoint do backend (sprint-004):
 *
 *   GET /descendencias[?rootId=<id>]  -> TreeNode[]  (api-descendencias)
 *
 * A árvore é montada a partir de pessoas.lider_id: cada nó é uma pessoa e seus
 * children são os liderados diretos. Sem rootId, o backend usa a pessoa
 * vinculada ao usuário (sua linha descendente). Reaproveita o transporte
 * autenticado (authedFetch) e o tratamento de 401 do dashboard-api.
 */

import { ApiError, authedFetch } from "./dashboard-api";

/** Nó do organograma de descendências (TreeNode do backend). */
export interface TreeNode {
  id: string;
  nome: string;
  tipo: string | null;
  children: TreeNode[];
}

export async function fetchDescendencias(
  token: string,
  rootId?: string | null,
  signal?: AbortSignal,
): Promise<TreeNode[]> {
  const query = rootId ? `?rootId=${encodeURIComponent(rootId)}` : "";
  const res = await authedFetch(token, `/descendencias${query}`, { signal, cache: "no-store" });
  if (!res.ok) {
    throw new ApiError(res.status, "Não foi possível carregar o organograma.");
  }
  return (await res.json()) as TreeNode[];
}

/** Conta recursivamente os liderados (descendentes) de um nó. */
export function countDescendants(node: TreeNode): number {
  return node.children.reduce(
    (sum, child) => sum + 1 + countDescendants(child),
    0,
  );
}

/** Iniciais para o avatar (até 2 letras das primeiras palavras do nome). */
export function initials(nome: string): string {
  const parts = nome.trim().split(/\s+/).filter(Boolean);
  const first = parts[0];
  if (!first) return "?";
  if (parts.length === 1) return first.slice(0, 2).toUpperCase();
  const last = parts[parts.length - 1] ?? first;
  return ((first[0] ?? "") + (last[0] ?? "")).toUpperCase();
}

export interface PessoaJornada {
  id: string;
  nome: string;
  etapa: string | null;
  lider_id: string | null;
}

export type EtapaJornada = "discipular" | "enviar";

async function jornada<T>(token: string, path: string, init: RequestInit): Promise<T> {
  const res = await authedFetch(token, path, { ...init, cache: "no-store" });
  if (!res.ok) {
    const body: { detail?: unknown } = await res.json().catch(() => ({}));
    throw new ApiError(res.status, typeof body.detail === "string" ? body.detail : "Não foi possível atualizar a Jornada.");
  }
  return res.json() as Promise<T>;
}

export function buscarJornada(token: string, q: string, lideres: boolean, signal: AbortSignal) {
  const query = new URLSearchParams({ q, lideres: String(lideres) });
  return jornada<PessoaJornada[]>(token, `/pipeline/jornada/pessoas?${query}`, { signal });
}

export function moverNaJornada(token: string, pessoaId: string, etapa: EtapaJornada, signal: AbortSignal) {
  return jornada<{ etapa: string }>(token, "/pipeline", {
    method: "PUT", signal, body: JSON.stringify({ pessoaId, etapa }),
  });
}

export function definirLiderMinisterial(token: string, pessoaId: string, liderId: string, signal: AbortSignal) {
  return jornada<{ pessoaId: string; liderId: string }>(token, `/pipeline/jornada/pessoas/${encodeURIComponent(pessoaId)}/lider`, {
    method: "PUT", signal, body: JSON.stringify({ liderId }),
  });
}
