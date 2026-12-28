// @vitest-environment jsdom
/**
 * A ajuda do painel e o uso de IA ficam fora da tela nesta versão, para todos os
 * papéis, pela lista única de partes escondidas. Os componentes continuam no código:
 * ao abrir a parte na lista, ela volta para quem podia vê-la.
 *
 * Sem JSX (createElement): o tsconfig do Next usa jsx:"preserve".
 */
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { HiddenFeature } from "@/lib/hidden-features";
import { PermissionsProvider } from "@/lib/permissions-context";

const estado = vi.hoisted(() => ({ roles: [] as string[], abertas: new Set<string>() }));
// Sem nada aberto, vale a lista de verdade: a mesma que vai para o ar.
vi.mock("@/lib/hidden-features", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/hidden-features")>();
  return { ...real, isHidden: (parte: HiddenFeature) => !estado.abertas.has(parte) && real.isHidden(parte) };
});

vi.mock("@/lib/auth-context", () => ({
  useOptionalAuth: () => null,
  useAuth: () => ({
    token: "token-ficticio",
    user: {
      appUserId: "u1", churchId: "c1", email: "conta@example.invalid", nome: "Conta Fictícia", chatNome: null,
      roles: estado.roles, isOwner: false, igrejaNome: "Igreja Teste", igrejaLogoUrl: null,
    },
    logout: vi.fn(),
    expireSession: vi.fn(),
  }),
}));

vi.mock("@/components/dashboard/DashboardScreen", () => ({ DashboardScreen: () => null }));

const { AppShell } = await import("./AppShell");

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function partesNaTela(): Promise<string[]> {
  await act(async () => root.render(h(PermissionsProvider, null, h(AppShell))));
  return [...container.querySelectorAll("#main-content summary")].map((summary) => summary.textContent ?? "");
}

beforeEach(() => {
  estado.abertas.clear();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 404 })));
  window.matchMedia = window.matchMedia ?? ((query: string) => ({
    matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
  }) as unknown as MediaQueryList);
  window.location.hash = "#dashboard";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.location.hash = "";
  vi.unstubAllGlobals();
});

it.each([
  [["admin", "pastor"]], [["pastor"]], [["lider_celula"]], [["membro"]],
])("com o papel %j, nem a ajuda nem o uso de IA aparecem", async (roles) => {
  estado.roles = roles;
  expect(await partesNaTela()).toEqual([]);
});

it.each([
  [["admin", "pastor"], ["Ajuda do painel", "Uso de IA da igreja"]],
  [["lider_celula"], ["Ajuda do painel"]],
])("abertas na lista, voltam para o papel %j", async (roles, partes) => {
  estado.roles = roles;
  estado.abertas = new Set(["ajudaPainel", "usoIaIgreja"]);
  expect(await partesNaTela()).toEqual(partes);
});
