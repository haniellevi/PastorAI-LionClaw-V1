// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DEFAULT_PERMISSIONS } from "@/lib/permissions";

const estado = vi.hoisted(() => ({ roles: ["pastor"] as string[], escondidas: new Set<string>() }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { roles: estado.roles } }) }));
vi.mock("@/lib/permissions-context", () => ({ usePermissions: () => ({ matrix: DEFAULT_PERMISSIONS }) }));
vi.mock("@/lib/hidden-features", () => ({ isHidden: (parte: string) => estado.escondidas.has(parte) }));

const { ModuleTabs } = await import("./ModuleTabs");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function abas(group: "consolidar" | "discipular"): string[] {
  act(() => root.render(<ModuleTabs group={group} />));
  return [...container.querySelectorAll("nav a, nav button")].map((aba) => aba.textContent ?? "");
}

beforeEach(() => {
  estado.roles = ["pastor"];
  estado.escondidas.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it.each(["pastor", "admin"])("%s: sem as duas abas escondidas, as vizinhas continuam", (papel) => {
  estado.roles = [papel];
  estado.escondidas.add("universidadeVida").add("capacitacaoDestino");
  expect(abas("consolidar")).toEqual(["Consolidar", "Consolidação Individual"]);
  expect(abas("discipular")).toEqual(["G12 · Descendências", "Central de Célula"]);
});

it("devolvidas, as duas abas voltam ao lugar delas", () => {
  expect(abas("consolidar")).toEqual(["Consolidar", "Consolidação Individual", "Universidade da Vida"]);
  expect(abas("discipular")).toEqual(["G12 · Descendências", "Capacitação Destino", "Central de Célula"]);
});
