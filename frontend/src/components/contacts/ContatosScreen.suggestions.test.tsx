// @vitest-environment jsdom
/** Sugestões de vínculo por visita na ficha da pessoa: escondidas ou devolvidas pelo lugar único. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Contact } from "@/lib/contacts-api";

const estado = vi.hoisted(() => ({ roles: ["admin"] as string[], escondidas: new Set<string>(), expire: vi.fn() }));
vi.mock("@/lib/hidden-features", () => ({ isHidden: (parte: string) => estado.escondidas.has(parte) }));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ token: "fake", user: { roles: estado.roles }, expireSession: estado.expire }),
}));
const contato: Contact = {
  id: "synthetic", nome: "Pessoa sintética", telefone: "5500000000000", email: null, genero: null, tipo: "visitante",
  etapa: "ganhar", subetapa: null, acompanhamento: null, semInteresse: false, semInteresseMotivo: null, presencasCelula: 1,
  aceitouJesus: false, celulaId: null, liderId: null, aptoLider: false, liderDeCelula: false, arquivada: false,
};
vi.mock("@/lib/contacts-api", async (original) => ({
  ...(await original<typeof import("@/lib/contacts-api")>()),
  fetchContactsPage: async () => ({ items: [contato], page: 1, pageSize: 50, total: 1 }),
  fetchContactDetail: async () => contato,
}));
vi.mock("@/lib/dashboard-api", async (original) => ({
  ...(await original<typeof import("@/lib/dashboard-api")>()),
  fetchCells: async () => ({ items: [], page: 1, pageSize: 100, total: 0 }),
}));
vi.mock("../enviar/AvaliacaoPanel", () => ({ AvaliacaoPanel: () => <p>Avaliação isolada</p> }));
vi.mock("./VisitCellSuggestions", () => ({
  VisitCellSuggestions: ({ personId }: { personId?: string }) => <p>Sugestões de {personId}</p>,
}));

const { ContatosScreen } = await import("./ContatosScreen");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function abrirFicha(): Promise<string> {
  const esperar = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  await act(async () => root.render(<ContatosScreen />));
  await esperar();
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Abrir pessoa: Pessoa sintética"]')!.click());
  await esperar();
  return container.querySelector("#people-detail")!.textContent ?? "";
}

beforeEach(() => {
  estado.escondidas.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("escondidas: a ficha abre sem elas e mantém o resto", async () => {
  estado.escondidas.add("sugestoesPorVisita");
  const ficha = await abrirFicha();
  expect(ficha).not.toContain("Sugestões");
  expect(ficha).toContain("Vincular célula");
  expect(ficha).toContain("Avaliação isolada");
});

it("devolvidas: a ficha volta a mostrar as da pessoa aberta", async () => {
  expect(await abrirFicha()).toContain("Sugestões de synthetic");
});
