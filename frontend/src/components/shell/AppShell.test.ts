// @vitest-environment jsdom
/**
 * M7B-Visual-W1 (revisão externa, achado #2 — contrato central): Sidebar e
 * BottomNav têm de concordar na MESMA rota já resolvida pelo AppShell, nunca
 * cada um recalculando a partir do hash cru — inclusive quando o deep-link
 * pedido é bloqueado (ex.: tela "em breve") e o AppShell normaliza para
 * #dashboard. Antes desta correção, o BottomNav lia o hash cru via seu próprio
 * useHashRoute(), então podia mostrar um item ativo diferente da Sidebar por
 * um instante (até o hashchange do redirect chegar até ele).
 *
 * Sem JSX (createElement): o tsconfig do Next usa jsx:"preserve".
 */
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PermissionsProvider } from "@/lib/permissions-context";

const estado = vi.hoisted(() => ({ roles: ["pastor"] as string[] }));
vi.mock("@/lib/hidden-features", () => ({
  isHidden: (parte: string) => ["universidadeVida", "capacitacaoDestino"].includes(parte),
}));

vi.mock("@/lib/auth-context", () => ({
  useOptionalAuth: () => null,
  useAuth: () => ({
    user: {
      appUserId: "u1",
      churchId: "c1",
      email: "ana@example.com",
      nome: "Ana Pastora",
      chatNome: null,
      roles: estado.roles,
      isOwner: false,
      igrejaNome: "Igreja Teste",
      igrejaLogoUrl: null,
    },
    logout: vi.fn(),
  }),
}));

// Telas reais (dashboard/inbox) têm suas próprias buscas de dados e efeitos —
// fora do escopo deste teste de contrato de navegação, então viram stubs.
vi.mock("@/components/dashboard/DashboardScreen", () => ({
  DashboardScreen: () => null,
}));
vi.mock("@/components/inbox/InboxScreen", () => ({
  InboxScreen: () => null,
}));

const { AppShell } = await import("./AppShell");

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function render() {
  act(() => {
    root.render(h(PermissionsProvider, null, h(AppShell)));
  });
}

beforeEach(() => {
  estado.roles = ["pastor"];
  // jsdom não implementa matchMedia — useDrawerA11y (Gate 6) e algumas telas
  // consultam o breakpoint mobile no mount. Sempre "não é mobile" basta aqui.
  window.matchMedia =
    window.matchMedia ??
    ((query: string) =>
      ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.location.hash = "";
});

describe("AppShell — Sidebar e BottomNav concordam na rota já resolvida", () => {
  it("oferece salto para o conteúdo e nomeia o landmark principal pelo título da tela", () => {
    window.location.hash = "#dashboard";
    render();

    const skip = container.querySelector<HTMLAnchorElement>(".skip-link");
    const main = container.querySelector<HTMLElement>("#main-content");
    expect(skip?.getAttribute("href")).toBe("#main-content");
    expect(main?.getAttribute("aria-labelledby")).toBe("screen-title");
    expect(main?.getAttribute("tabindex")).toBe("-1");

    act(() => skip?.click());
    expect(document.activeElement).toBe(main);
    expect(window.location.hash).toBe("#dashboard");
  });

  it("move o foco para o conteúdo principal depois de trocar de rota", () => {
    window.location.hash = "#dashboard";
    render();

    const firstNav = container.querySelector<HTMLElement>(".nav-item");
    firstNav?.focus();
    act(() => {
      window.location.hash = "#inbox";
      window.dispatchEvent(new Event("hashchange"));
    });

    expect(document.activeElement).toBe(container.querySelector("#main-content"));
  });

  it("deep-link sem permissão (#contatos): AppShell resolve pra #dashboard e Sidebar+BottomNav mostram EXATAMENTE UM aria-current=page cada, no mesmo alvo", () => {
    window.location.hash = "#contatos";
    render();

    // AppShell normalizou o hash (rota bloqueada não é o que fica na URL).
    expect(window.location.hash).toBe("#dashboard");

    const current = container.querySelectorAll('[aria-current="page"]');
    expect(current).toHaveLength(2); // 1 nav-item (Sidebar) + 1 bn-item (BottomNav)

    const sidebarActive = container.querySelector(".nav-item.active");
    const bottomNavActive = container.querySelector(".bn-item.active");
    expect(sidebarActive).not.toBeNull();
    expect(bottomNavActive).not.toBeNull();

    // Mesma rota resolvida (#dashboard) nos dois — não o alvo bloqueado pedido.
    expect(sidebarActive!.getAttribute("aria-label")).toBe("Painel de Hoje");
    expect(bottomNavActive!.getAttribute("href")).toBe("#dashboard");
    expect(bottomNavActive!.textContent).toContain("Hoje");
  });

  it("rota permitida direto (#inbox): Sidebar e BottomNav concordam sem precisar de redirect", () => {
    window.location.hash = "#inbox";
    render();

    expect(window.location.hash).toBe("#inbox");
    const current = container.querySelectorAll('[aria-current="page"]');
    expect(current).toHaveLength(2);

    const bottomNavActive = container.querySelector(".bn-item.active");
    expect(bottomNavActive!.getAttribute("href")).toBe("#inbox");
  });

  it("deep-link administrativo (#contatos/<id>) não vaza para a superfície operacional", () => {
    window.location.hash = "#contatos/p1";
    render();

    expect(window.location.hash).toBe("#dashboard");
  });

  it.each([
    ["#universidade-vida", "pastor"],
    ["#universidade-vida", "admin"],
    ["#capacitacao", "pastor"],
    ["#capacitacao/turma-1", "admin"],
  ])("endereço guardado de uma aba escondida (%s, %s) cai em Hoje, uma vez só", (endereco, papel) => {
    estado.roles = [papel];
    window.location.hash = endereco;
    const mudancas: string[] = [];
    const anotar = () => mudancas.push(window.location.hash);
    window.addEventListener("hashchange", anotar);
    render();
    act(() => { window.dispatchEvent(new Event("hashchange")); });
    window.removeEventListener("hashchange", anotar);

    expect(window.location.hash).toBe("#dashboard");
    expect(new Set(mudancas)).toEqual(new Set(["#dashboard"]));
    expect(container.querySelector(".nav-item.active")?.getAttribute("aria-label")).toBe("Painel de Hoje");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
