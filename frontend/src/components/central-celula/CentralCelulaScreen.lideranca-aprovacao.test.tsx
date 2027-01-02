// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import type { HiddenFeature } from "@/lib/hidden-features";
import { CentralCelulaScreen } from "./CentralCelulaScreen";

const session = vi.hoisted(() => ({
  token: "sessao-pastoral-ficticia",
  user: { appUserId: "conta-ficticia", churchId: "igreja-ficticia", roles: ["pastor"] },
  expireSession: vi.fn(),
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => session }));
vi.mock("@/lib/hidden-features", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/hidden-features")>();
  return {
    ...actual,
    isHidden: (feature: HiddenFeature) => feature === "pedidoAbrirCelula" || feature === "pedidoNomearLider"
      ? false : actual.isHidden(feature),
  };
});

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const endpoint = "/enviar/pedidos-lideranca";
const approval = `${endpoint}/abertura-ficticia/aprovar`;
const unavailable = "Pedidos de liderança indisponíveis no momento.";
const genericError = "Não foi possível concluir o pedido.";
const legacyQueueLabel = 'section[aria-label="Fila de solicitações"]';
const newQueueLabel = 'section[aria-label="Pedidos de liderança"]';
const confirmationLabel = '[role="group"][aria-label="Revisar decisão"]';
const opening = {
  id: "abertura-ficticia", nome: "Célula Fictícia Nova", candidato: "Candidata Fictícia",
  celula_id: null, celula_nome: null, bairro: "Bairro Fictício", cobertura: null,
};
const nomination = {
  id: "nomeacao-ficticia", nome: null, candidato: "Candidato Fictício",
  celula_id: "celula-ficticia", celula_nome: "Célula Fictícia Existente", bairro: null, cobertura: null,
};

function pageOf(items: unknown[] = []) {
  return { items, total: items.length, page: 1, pageSize: 20 };
}

function button(scope: ParentNode, label: string) {
  return [...scope.querySelectorAll("button")].find(item => item.textContent?.trim() === label);
}

async function click(scope: ParentNode, label: string) {
  const control = button(scope, label);
  expect(control?.disabled, label).toBe(false);
  await act(async () => control!.click());
}

async function withApproval(response: Response, check: (host: HTMLElement) => void) {
  const requests: { method: string; path: string; auth: string | null; body: BodyInit | null | undefined }[] = [];
  const unexpected: string[] = [];
  const leadershipReads = [
    `${endpoint}/capacidade`, endpoint, `${endpoint}/meus?page=1&pageSize=1`,
  ].map(path => ({ path, method: "GET", auth: `Bearer ${session.token}`, body: undefined }));
  const writes = () => requests.filter(request => request.method !== "GET");
  const leadership = () => requests.filter(request => request.path.startsWith(endpoint));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.useFakeTimers();
  session.expireSession.mockClear();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    const method = init?.method ?? "GET";
    requests.push({ method, path, auth: new Headers(init?.headers).get("Authorization"), body: init?.body });
    if (method === "POST" && path === approval) return response;
    if (method === "GET") {
      switch (url.pathname) {
        case `${endpoint}/capacidade`: return Response.json({ solicitar: true, aprovar: true });
        case endpoint: return Response.json([opening, nomination]);
        case `${endpoint}/meus`: return Response.json({ ...pageOf(), pageSize: 1 });
        case "/cell-central/dashboard": return Response.json({
          relatorios_pendentes: 0, solicitacoes_aguardando: 0, celulas_com_alerta: 0,
          multiplicacoes_pendentes: 0, avisos_recentes: 0, materiais_recentes: 0,
        });
        case "/cell-central/pending-reports": return Response.json({ items: [], page: 1, page_size: 100 });
        case "/cell-central/health": return Response.json({ cells: [] });
        case "/multiplicacoes": return Response.json({ pendentes: [], registradas: [] });
        case "/cell-requests": return Response.json(pageOf());
      }
    }
    unexpected.push(`${method} ${path}`);
    throw new Error("Requisição fora da simulação.");
  });
  try {
    await act(async () => root.render(<CentralCelulaScreen />));
    await click(host, "Solicitações");
    expect(leadership()).toEqual(leadershipReads);
    const queue = host.querySelector(newQueueLabel);
    expect(queue?.querySelectorAll("article")).toHaveLength(2);
    expect(host.querySelector(legacyQueueLabel)).not.toBeNull();
    await click(queue!, "Aprovar abertura");
    expect(queue?.querySelector(confirmationLabel)?.textContent).toContain("Reencontro registrado");
    expect(button(queue!, "Atualizar fila")?.disabled).toBe(false);
    expect(writes()).toEqual([]);
    await click(queue!, "Confirmar aprovação");
    check(host);

    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    check(host);
    const post = { path: approval, method: "POST", auth: `Bearer ${session.token}`, body: undefined };
    expect(writes()).toEqual([post]);
    expect(leadership()).toEqual([...leadershipReads, post]);
    expect(host.textContent).not.toContain("Pedido aprovado.");
    expect(host.querySelector(legacyQueueLabel)).not.toBeNull();
    expect(session.expireSession).not.toHaveBeenCalled();
    expect(unexpected).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
}

function expectQueueKept(host: HTMLElement, detail: string) {
  const queue = host.querySelector(newQueueLabel);
  expect(queue?.querySelectorAll("article")).toHaveLength(2);
  const review = queue!.querySelector(confirmationLabel);
  expect(review?.querySelector('[role="alert"]')?.textContent).toBe(detail);
  expect(review?.closest("article")?.textContent).toContain(opening.nome);
  expect(button(review!, "Confirmar aprovação")?.disabled).toBe(false);
  expect(button(review!, "Voltar")?.disabled).toBe(false);
  const other = [...queue!.querySelectorAll("article")].find(item => item.textContent?.includes(nomination.celula_nome));
  expect(button(other!, "Aprovar nomeação")?.disabled).toBe(false);
  expect(button(other!, "Recusar")?.disabled).toBe(false);
  expect(button(queue!, "Atualizar fila")?.disabled).toBe(false);
}

it.each([
  ["CENTRAL-01", 404], ["CENTRAL-02", 503],
] as const)("[%s] mantém a fila após POST %s sem corpo de resposta", async (_id, status) => {
  await withApproval(new Response(null, { status }), host => expectQueueKept(host, genericError));
});

it.each([
  ["CENTRAL-03", 404], ["CENTRAL-04", 503],
] as const)("[%s] oculta a fila após POST %s com indisponibilidade explícita", async (_id, status) => {
  await withApproval(Response.json({ detail: unavailable }, { status }), host => {
    expect(host.querySelector(newQueueLabel)).toBeNull();
    expect(host.querySelector(confirmationLabel)).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(unavailable);
    expect(host.textContent).not.toContain(opening.nome);
    expect(host.textContent).not.toContain(nomination.celula_nome);
    for (const label of ["Aprovar abertura", "Aprovar nomeação", "Confirmar aprovação", "Voltar", "Recusar", "Atualizar fila"]) {
      expect(button(host, label), label).toBeUndefined();
    }
  });
});

it.each([
  ["CENTRAL-05", 404, "Solicitação não encontrada."],
  ["CENTRAL-06", 503, "Falha temporária."],
] as const)("[%s] conserva a fila após POST %s com erro do pedido: %s", async (_id, status, detail) => {
  await withApproval(Response.json({ detail }, { status }), host => expectQueueKept(host, detail));
});
