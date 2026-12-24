// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  useAuth: vi.fn(), capability: vi.fn(), get: vi.fn(), save: vi.fn(), expireSession: vi.fn(),
  getPublic: vi.fn(), savePublic: vi.fn(),
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: mocks.useAuth }));
vi.mock("@/lib/church-cadastro-api", () => ({
  fetchChurchCadastroCapability: mocks.capability,
  getChurchCadastro: mocks.get,
  saveChurchCadastro: mocks.save,
}));
vi.mock("@/lib/agent-api", () => ({
  fetchPublicAgentProfile: mocks.getPublic,
  savePublicAgentProfile: mocks.savePublic,
}));

import { CadastroIgrejaScreen } from "./CadastroIgrejaScreen";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
const empty = { enderecoInstitucional: null, horariosCulto: null };
const publicFacts = {
  enderecoIgreja: "Rua Exemplo, 100", horariosCulto: "Domingo, 19h",
  celulas: [{ bairro: "Centro", nome: "Célula Modelo", encontro: "terça, 19h" }],
};

function render(token = "sessao-a", churchId = "igreja-a") {
  mocks.useAuth.mockReturnValue({
    token, user: { appUserId: `user-${churchId}`, churchId, roles: ["admin"] },
    expireSession: mocks.expireSession,
  });
  act(() => root.render(h(CadastroIgrejaScreen)));
}

function change(id: string, value: string) {
  const input = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`);
  if (!input) throw new Error(`Campo ausente: ${id}`);
  const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.capability.mockResolvedValue(true);
  mocks.get.mockResolvedValue(empty);
  mocks.save.mockImplementation(async (_token, data) => data);
  mocks.getPublic.mockResolvedValue({ configured: true, informacoesPublicas: publicFacts });
  mocks.savePublic.mockImplementation(async (_token, facts) => ({ configured: true, informacoesPublicas: facts }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

it("servidor sem a rota nova abre o formulário de informações públicas no lugar do aviso", async () => {
  mocks.capability.mockResolvedValue(false);
  await act(async () => render());
  expect(container.textContent).toContain("Cadastro da igreja");
  expect(container.querySelector<HTMLInputElement>("#publicEndereco")?.value).toBe("Rua Exemplo, 100");
  expect(container.querySelector<HTMLTextAreaElement>("#publicHorarios")?.value).toBe("Domingo, 19h");
  expect(container.querySelector<HTMLInputElement>("#publicNome0")?.value).toBe("Célula Modelo");
  expect(container.textContent).not.toContain("indisponível");
  expect(container.querySelector("#cadastroEndereco")).toBeNull();
  act(() => change("publicHorarios", "Domingo, 18h"));
  await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click());
  expect(mocks.savePublic).toHaveBeenCalledWith("sessao-a", { ...publicFacts, horariosCulto: "Domingo, 18h" });
  expect(container.textContent).toContain("Informações públicas salvas.");
  expect(mocks.get).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();
});

it("rota nova no ar não abre nem lê o formulário antigo", async () => {
  await act(async () => render());
  expect(container.querySelector("#cadastroEndereco")).not.toBeNull();
  expect(container.querySelector("#publicEndereco")).toBeNull();
  expect(mocks.getPublic).not.toHaveBeenCalled();
});

it("falha ao consultar o servidor mostra erro com nova tentativa, sem abrir o formulário antigo", async () => {
  mocks.capability.mockRejectedValueOnce(new Error("servidor fora"));
  await act(async () => render());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Não foi possível carregar o cadastro da igreja.");
  expect(container.querySelector("#publicEndereco")).toBeNull();
  expect(mocks.getPublic).not.toHaveBeenCalled();
  const retry = [...container.querySelectorAll("button")].find((item) => item.textContent === "Tentar novamente");
  await act(async () => retry?.click());
  expect(container.querySelector("#cadastroEndereco")).not.toBeNull();
});

it("papel sem admin não consulta nem edita o cadastro", async () => {
  mocks.useAuth.mockReturnValue({
    token: "sessao-a", user: { appUserId: "user-a", churchId: "igreja-a", roles: ["pastor"] },
    expireSession: mocks.expireSession,
  });
  await act(async () => root.render(h(CadastroIgrejaScreen)));
  expect(container.textContent).toContain("Somente administradores");
  expect(mocks.capability).not.toHaveBeenCalled();
  expect(mocks.getPublic).not.toHaveBeenCalled();
  expect(container.querySelector("#cadastroEndereco")).toBeNull();
  expect(container.querySelector("#publicEndereco")).toBeNull();
});

it("admin salva e reabre somente endereço institucional e horários", async () => {
  await act(async () => render());
  act(() => { change("cadastroEndereco", " Rua Exemplo, 100 "); change("cadastroHorarios", " Domingo, 19h "); });
  await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click());
  expect(mocks.save).toHaveBeenCalledWith("sessao-a", {
    enderecoInstitucional: "Rua Exemplo, 100", horariosCulto: "Domingo, 19h",
  }, expect.any(AbortSignal));
  expect(container.textContent).toContain("Cadastro salvo.");
  act(() => root.unmount());
  root = createRoot(container);
  mocks.get.mockResolvedValueOnce({ enderecoInstitucional: "Rua Exemplo, 100", horariosCulto: "Domingo, 19h" });
  await act(async () => render());
  expect(container.querySelector<HTMLInputElement>("#cadastroEndereco")?.value).toBe("Rua Exemplo, 100");
});

it("troca de tenant mascara valores antigos e ignora GET tardio sem suporte", async () => {
  await act(async () => render());
  act(() => change("cadastroEndereco", "Endereco A"));
  mocks.capability.mockResolvedValueOnce(false);
  render("sessao-b", "igreja-b");
  expect(container.textContent).not.toContain("Endereco A");
  await act(async () => Promise.resolve());
  expect(container.querySelector("#cadastroEndereco")).toBeNull();
  expect(mocks.save).not.toHaveBeenCalled();
});

it("GET antigo resolvido após troca não expõe dados na nova sessão", async () => {
  let resolveA!: (value: unknown) => void;
  mocks.get.mockReturnValueOnce(new Promise((resolve) => { resolveA = resolve; }));
  await act(async () => render());
  mocks.capability.mockResolvedValueOnce(false);
  await act(async () => render("sessao-a", "igreja-b"));
  await act(async () => resolveA({ enderecoInstitucional: "Endereco A", horariosCulto: null }));
  expect(container.textContent).not.toContain("Endereco A");
  expect(container.querySelector("#cadastroEndereco")).toBeNull();
});

it("PUT antigo concluído após troca de sessão não sobrescreve B", async () => {
  let resolveA!: (value: unknown) => void;
  mocks.save.mockReturnValueOnce(new Promise((resolve) => { resolveA = resolve; }));
  await act(async () => render());
  act(() => change("cadastroEndereco", "Endereco A"));
  await act(async () => { container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click(); await Promise.resolve(); });
  mocks.get.mockResolvedValueOnce({ enderecoInstitucional: "Endereco B", horariosCulto: null });
  await act(async () => render("sessao-b", "igreja-b"));
  await act(async () => resolveA({ enderecoInstitucional: "Endereco A", horariosCulto: null }));
  expect(container.querySelector<HTMLInputElement>("#cadastroEndereco")?.value).toBe("Endereco B");
  expect(container.textContent).not.toContain("Cadastro salvo.");
});
