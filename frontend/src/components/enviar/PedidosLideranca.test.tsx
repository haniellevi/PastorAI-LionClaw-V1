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

it("mostra o bairro e preserva o pedido após recusa de Reencontro", async () => {
  fetchApi.mockResolvedValueOnce(Response.json({ solicitar: true, aprovar: true }))
    .mockResolvedValueOnce(Response.json([{
      id: "pedido-ficticio", nome: "Nova célula", bairro: "Bairro fictício",
      candidato: "Pessoa fictícia", celula_id: null, cobertura: "Equipe fictícia",
    }]))
    .mockResolvedValueOnce(Response.json({ detail: "A pessoa ainda não fez o Reencontro." }, { status: 422 }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PedidosLideranca token="ficticio" onExpired={vi.fn()} central abertura />));
    expect(host.textContent).toContain("Bairro fictício");
    await act(async () => host.querySelector("button")?.click());
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Reencontro");
    expect(host.querySelector("button")).not.toBeNull();
  } finally { await act(async () => root.unmount()); }
});

it.each([404, 503])("oculta Central e atalho quando uma aprovação encontra indisponibilidade %s", async status => {
  fetchApi.mockResolvedValueOnce(Response.json({ solicitar: true, aprovar: true }))
    .mockResolvedValueOnce(Response.json([{
      id: "pedido-ficticio", nome: "Nova célula", bairro: "Bairro fictício",
      candidato: "Pessoa fictícia", celula_id: null, cobertura: "Equipe fictícia",
    }]))
    .mockResolvedValueOnce(new Response(null, { status }));
  const host = document.createElement("div");
  const root = createRoot(host);
  const onDisponivel = vi.fn();
  try {
    await act(async () => root.render(<PedidosLideranca token="ficticio" onExpired={vi.fn()}
      onDisponivel={onDisponivel} central abertura />));
    expect(host.querySelector("button")).not.toBeNull();
    await act(async () => host.querySelector("button")?.click());
    expect(host.querySelector("section")).toBeNull();
    expect(onDisponivel).toHaveBeenLastCalledWith(false);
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
