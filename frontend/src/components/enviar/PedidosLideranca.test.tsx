// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { PedidosLideranca } from "./PedidosLideranca";

const fetchApi = vi.hoisted(() => vi.fn());
vi.mock("@/lib/dashboard-api", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/dashboard-api")>()),
  authedFetch: fetchApi,
}));
vi.mock("../lookups/PaginatedLookup", () => ({ PaginatedLookup: () => null }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

it.each([404, 503])("mantém os formulários ocultos quando a capacidade retorna %s", async status => {
  fetchApi.mockResolvedValueOnce(new Response(null, { status }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PedidosLideranca token="ficticio" onExpired={vi.fn()} abertura />));
    expect(host.querySelector("form")).toBeNull();
  } finally { await act(async () => root.unmount()); }
});

const centralAccess = { solicitar: true, aprovar: true };
const opening = {
  id: "abertura", nome: "Nova célula", bairro: "Bairro fictício",
  candidato: "Pessoa fictícia", celula_id: null, cobertura: "Equipe fictícia",
};
const nomination = {
  id: "nomeacao", nome: null, celula_nome: "Célula existente", candidato: "Outra pessoa",
  celula_id: "celula-ficticia", bairro: null, cobertura: null,
};
const unavailable = "Pedidos de liderança indisponíveis no momento.";

function queue(historyStatus = 200) {
  fetchApi.mockReset().mockResolvedValueOnce(Response.json(centralAccess))
    .mockResolvedValueOnce(Response.json([opening, nomination]))
    .mockResolvedValueOnce(historyStatus === 200
      ? Response.json({ items: [], total: 0, page: 1, pageSize: 1 })
      : Response.json({ detail: "Not Found" }, { status: historyStatus }));
}

async function click(host: ParentNode, label: string) {
  const button = [...host.querySelectorAll("button")].find(item => item.textContent === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

it("avisa sobre os efeitos antes de aprovar, limpa o erro técnico de Reencontro e mantém a fila", async () => {
  queue();
  fetchApi.mockResolvedValueOnce(Response.json({ detail: "liderId: A pessoa ainda não fez o Reencontro." }, { status: 422 }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PedidosLideranca token="ficticio" onExpired={vi.fn()} central abertura nomeacao />));
    expect(host.textContent).toContain("Bairro fictício");
    await click(host, "Aprovar abertura");
    expect(host.textContent).toContain("acesso ativo");
    expect(host.textContent).toContain("Reencontro");
    expect(host.textContent).toContain("sairá da lista de membros");
    expect(fetchApi.mock.calls.every(([, , init]) => init.method !== "POST")).toBe(true);
    await click(host, "Confirmar aprovação");
    expect(host.querySelector("[role=alert]")?.textContent).toBe("A pessoa ainda não fez o Reencontro.");
    expect(host.textContent).toContain("Célula existente");
    expect(host.textContent).toContain("Nova célula");
  } finally { await act(async () => root.unmount()); }
});

it("recusa só com motivo e repõe a fila após conflito sem perder outras linhas", async () => {
  queue();
  fetchApi.mockResolvedValueOnce(Response.json({ detail: "Este pedido já foi aprovado." }, { status: 409 }))
    .mockResolvedValueOnce(Response.json([nomination]));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PedidosLideranca token="ficticio" onExpired={vi.fn()} central abertura nomeacao />));
    await click(host.querySelector("article")!, "Recusar");
    const field = host.querySelector("textarea")!;
    expect(field.maxLength).toBe(2000);
    const fill = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await fill("    ");
    expect([...host.querySelectorAll("button")].find(item => item.textContent === "Confirmar recusa")?.disabled).toBe(true);
    await fill("  Converse com a equipe.  ");
    await click(host, "Confirmar recusa");
    expect(fetchApi.mock.calls.find(([, , init]) => init.method === "POST")?.slice(1)).toEqual([
      "/enviar/pedidos-lideranca/abertura/recusar",
      expect.objectContaining({ body: JSON.stringify({ motivo: "Converse com a equipe." }) }),
    ]);
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Este pedido já foi aprovado.");
    expect(host.textContent).toContain("Célula existente");
    expect(host.textContent).not.toContain("Nova célula");
  } finally { await act(async () => root.unmount()); }
});

it.each([
  [404, "Solicitação não encontrada.", true], [503, "Falha temporária.", true],
  [404, unavailable, false], [503, unavailable, false],
] as const)("trata %s %s sem confundir erro de um pedido com gate", async (status, detail, stillVisible) => {
  queue();
  fetchApi.mockResolvedValueOnce(Response.json({ detail }, { status }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PedidosLideranca token="ficticio" onExpired={vi.fn()} central abertura nomeacao />));
    await click(host, "Aprovar abertura");
    await click(host, "Confirmar aprovação");
    expect(host.textContent).toContain(detail);
    expect(host.textContent?.includes("Célula existente")).toBe(stillVisible);
  } finally { await act(async () => root.unmount()); }
});

it("mantém a aprovação no servidor anterior e esconde a recusa e a previsão sobre os membros", async () => {
  queue(404);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PedidosLideranca token="ficticio" onExpired={vi.fn()} central abertura />));
    expect(host.textContent).not.toContain("Recusar");
    await click(host, "Aprovar abertura");
    expect(host.textContent).not.toContain("sairá da lista de membros");
    expect(host.textContent).toContain("Reencontro");
  } finally { await act(async () => root.unmount()); }
});

it("descarta capacidade de sessão anterior e exige nova confirmação na atualização", async () => {
  let resolver!: (response: Response) => void;
  fetchApi.mockImplementationOnce(() => new Promise<Response>(fulfill => { resolver = fulfill; }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ solicitar: true, aprovar: false }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  const host = document.createElement("div");
  const root = createRoot(host);
  const onExpired = vi.fn();
  const onDisponivel = vi.fn();
  const render = (token: string, revisao: number) => act(async () => root.render(
    <PedidosLideranca token={token} onExpired={onExpired} onDisponivel={onDisponivel}
      revisaoCapacidade={revisao} abertura nomeacao />
  ));
  try {
    await render("primeira", 0);
    await render("segunda", 0);
    await act(async () => resolver(Response.json({ solicitar: true, aprovar: true })));
    expect(host.querySelector("form")).toBeNull();
    expect(onDisponivel).not.toHaveBeenCalledWith(true);
    await render("segunda", 1);
    expect(host.querySelector("form")).not.toBeNull();
    await render("segunda", 2);
    expect(host.querySelector("form")).toBeNull();
    expect(onDisponivel).toHaveBeenLastCalledWith(false);
  } finally { await act(async () => root.unmount()); }
});

it("permite aprovar durante a sonda de recusa e depois de um 503 limitado ao histórico", async () => {
  let finish!: (response: Response) => void;
  fetchApi.mockReset().mockResolvedValueOnce(Response.json(centralAccess))
    .mockResolvedValueOnce(Response.json([opening]))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(Response.json({ id: opening.id }))
    .mockResolvedValueOnce(Response.json([]));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PedidosLideranca token="ficticio" onExpired={vi.fn()} central abertura />));
    const button = [...host.querySelectorAll("button")].find(item => item.textContent === "Aprovar abertura");
    expect(button?.disabled).toBe(false);
    expect(host.textContent).not.toMatch(/\bRecusar\b/);
    await click(host, "Aprovar abertura");
    await act(async () => finish(Response.json({ detail: "Falha temporária na consulta." }, { status: 503 })));
    expect(host.textContent).toContain("Não foi possível verificar a recusa");
    await click(host, "Confirmar aprovação");
    expect(fetchApi.mock.calls.find(([, , init]) => init.method === "POST")?.[1]).toBe(
      "/enviar/pedidos-lideranca/abertura/aprovar",
    );
    expect(host.textContent).toContain("Pedido aprovado");
  } finally { await act(async () => root.unmount()); }
});

it.each([404, 503])("oculta os pedidos quando /meus retorna a negativa do recurso inteiro (%s)", async status => {
  fetchApi.mockReset().mockResolvedValueOnce(Response.json(centralAccess))
    .mockResolvedValueOnce(Response.json([opening]))
    .mockResolvedValueOnce(Response.json({ detail: unavailable }, { status }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PedidosLideranca token="ficticio" onExpired={vi.fn()} central abertura />));
    expect(host.querySelector("section")).toBeNull();
    expect(host.textContent).not.toContain("Aprovar");
  } finally { await act(async () => root.unmount()); }
});
