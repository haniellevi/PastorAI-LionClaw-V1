// @vitest-environment jsdom
/** Abas escondidas somem da tela Permissões, e o que já estava gravado para elas não muda. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  expireSession: vi.fn(),
  fetchPermissions: vi.fn(),
  savePermissions: vi.fn(),
  setMatrix: vi.fn(),
  escondidas: new Set<string>(),
}));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ token: "tenant-token-sintetico", expireSession: mocks.expireSession }),
}));
vi.mock("@/lib/permissions-context", () => ({ usePermissions: () => ({ setMatrix: mocks.setMatrix }) }));
vi.mock("@/lib/roles-api", async () => ({
  ...(await vi.importActual<typeof import("@/lib/roles-api")>("@/lib/roles-api")),
  fetchPermissions: mocks.fetchPermissions,
  savePermissions: mocks.savePermissions,
}));
vi.mock("@/lib/hidden-features", () => ({ isHidden: (parte: string) => mocks.escondidas.has(parte) }));

import type { PermissionMatrix } from "@/lib/permissions";
import { PermissoesScreen } from "./PermissoesScreen";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** Cada papel com um caso diferente: as duas abas, só uma, nenhuma. */
const GRAVADA: PermissionMatrix = {
  pastor: ["dashboard", "inbox", "ganhar", "universidade-vida", "capacitacao"],
  lider_g12: ["dashboard", "ganhar", "capacitacao"],
  lider_consol: ["dashboard", "consolidar", "universidade-vida"],
  lider_celula: ["dashboard", "minha-celula", "capacitacao"],
  lider_mult: ["dashboard", "enviar"],
  operador: ["dashboard", "inbox", "ganhar"],
  membro: ["dashboard", "calendario"],
};
const ABAS = ["universidade-vida", "capacitacao"];
const soAbas = (matriz: PermissionMatrix) =>
  Object.fromEntries(Object.entries(matriz).map(([papel, telas]) => [papel, (telas ?? []).filter((tela) => ABAS.includes(tela)).sort()]));

let container: HTMLDivElement;
let root: Root;

const marcar = (rotulo: string) =>
  container.querySelector<HTMLInputElement>(`.perm-desktop input[aria-label="${rotulo}"]`);
const botao = (texto: string) =>
  [...container.querySelectorAll("button")].find((item) => item.textContent === texto)!;

async function abrir() {
  mocks.fetchPermissions.mockResolvedValue(structuredClone(GRAVADA));
  mocks.savePermissions.mockImplementation(async (_token: string, matriz: PermissionMatrix) => matriz);
  await act(async () => root.render(<PermissoesScreen />));
}

beforeEach(() => {
  for (const mock of [mocks.expireSession, mocks.fetchPermissions, mocks.savePermissions, mocks.setMatrix]) mock.mockReset();
  mocks.escondidas.clear();
  mocks.escondidas.add("universidadeVida").add("capacitacaoDestino");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("não mostra as abas escondidas na tabela nem na lista do celular", async () => {
  await abrir();
  const colunas = [...container.querySelectorAll(".perm-table thead th")].map((th) => th.textContent);
  expect(colunas).toEqual(["Papel", "Hoje", "Conversas", "Ganhar", "Consolidar", "Consol. Individual", "G12",
    "Central Célula", "Minha célula", "Enviar", "Agenda"]);
  for (const linha of container.querySelectorAll(".perm-table tbody tr")) {
    expect(linha.querySelectorAll("td")).toHaveLength(colunas.length - 1);
  }
  const celular = [...container.querySelectorAll(".perm-mobile .perm-access-row")].map((linha) => linha.textContent ?? "");
  expect(celular).toHaveLength(colunas.length - 1);
  expect(celular.some((linha) => /UV|Capacitação/.test(linha))).toBe(false);
  // Abrir a tela não vira alteração pendente.
  expect(botao("Salvar permissões").disabled).toBe(true);
});

it("salvar outra permissão manda as abas escondidas como já estavam gravadas, papel por papel", async () => {
  await abrir();
  await act(async () => marcar("Pastor vê Ganhar")!.click());
  await act(async () => marcar("Líder de Célula vê Ganhar")!.click());
  expect(container.textContent).toContain("2 alterações não salvas");
  await act(async () => botao("Salvar permissões").click());

  const enviada = mocks.savePermissions.mock.calls[0]![1] as PermissionMatrix;
  expect(soAbas(enviada)).toEqual(soAbas(GRAVADA));
  expect(enviada.pastor).not.toContain("ganhar");
  expect(enviada.lider_celula).toContain("ganhar");
  expect(container.querySelector(".toast.ok")?.textContent).toContain("Permissões salvas");
  // Segunda gravação na mesma visita: o que voltou do servidor também é preservado.
  await act(async () => marcar("Operador vê Ganhar")!.click());
  await act(async () => botao("Salvar permissões").click());
  expect(soAbas(mocks.savePermissions.mock.calls[1]![1] as PermissionMatrix)).toEqual(soAbas(GRAVADA));
});

it("devolvidas, as duas voltam a ser editáveis com o que estava gravado", async () => {
  mocks.escondidas.clear();
  await abrir();
  expect(marcar("Pastor vê UV")?.checked).toBe(true);
  expect(marcar("Líder G12 vê UV")?.checked).toBe(false);
  expect(marcar("Líder G12 vê Capacitação")?.checked).toBe(true);
});
