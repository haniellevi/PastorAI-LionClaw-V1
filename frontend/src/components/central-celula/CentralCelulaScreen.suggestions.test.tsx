// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CentralCelulaScreen } from "./CentralCelulaScreen";

const mocks = vi.hoisted(() => ({
  expireSession: vi.fn(),
  roles: ["pastor"] as string[],
}));

/** Partes escondidas neste teste. Vazio = todas à mostra. */
const escondidas = vi.hoisted(() => new Set<string>());
vi.mock("@/lib/hidden-features", () => ({ isHidden: (parte: string) => escondidas.has(parte) }));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    token: "synthetic-token",
    user: { roles: mocks.roles },
    expireSession: mocks.expireSession,
  }),
}));

vi.mock("@/lib/church-cadastro-api", () => ({
  fetchChurchCadastroCapability: async () => false,
}));

vi.mock("@/lib/cells-api", async () => ({
  ...await vi.importActual<typeof import("@/lib/cells-api")>("@/lib/cells-api"),
  fetchCellListPage: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }),
}));

vi.mock("@/lib/contacts-api", async () => ({
  ...await vi.importActual<typeof import("@/lib/contacts-api")>("@/lib/contacts-api"),
  fetchContacts: async () => ({ items: [], total: 0 }),
}));

vi.mock("@/lib/dashboard-api", async () => ({
  ...await vi.importActual<typeof import("@/lib/dashboard-api")>("@/lib/dashboard-api"),
  fetchTeam: async () => ({ items: [], total: 0 }),
}));

vi.mock("./RequestsPanel", () => ({ RequestsPanel: () => <p>Decisões de solicitações</p> }));
vi.mock("./NoticesPanel", () => ({ NoticesPanel: () => <p>Avisos da central</p> }));
vi.mock("./MaterialsPanel", () => ({ MaterialsPanel: () => <p>Materiais de apoio</p> }));

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

type RouteReply = { status: number; body: unknown };

function stubApi(overrides: Record<string, RouteReply> = {}) {
  const defaults: Record<string, RouteReply> = {
    "/cell-central/visit-cell-suggestions": { status: 404, body: { detail: "Not Found" } },
    "/cell-central/dashboard": {
      status: 200,
      body: {
        relatorios_pendentes: 1,
        solicitacoes_aguardando: 2,
        celulas_com_alerta: 0,
        multiplicacoes_pendentes: 0,
        avisos_recentes: 3,
        materiais_recentes: 4,
      },
    },
    "/cell-central/pending-reports": {
      status: 200,
      body: {
        items: [{ reuniao_id: "r1", celula_id: "c1", celula_nome: "Célula Beta", lider_nome: "Líder Sintético", data: "2026-10-10" }],
        page: 1,
        page_size: 8,
      },
    },
    "/cell-central/health": { status: 200, body: { cells: [] } },
    "/cell-requests": { status: 200, body: { items: [], page: 1, pageSize: 8, total: 0 } },
    "/multiplicacoes": { status: 200, body: { pendentes: [], registradas: [] } },
    ...overrides,
  };
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const pathname = new URL(String(input), "http://localhost:8000").pathname;
    calls.push(pathname);
    const reply = defaults[pathname] ?? { status: 200, body: {} };
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "Content-Type": "application/json" },
    });
  }));
  return calls;
}

async function renderScreen() {
  await act(async () => {
    root.render(<CentralCelulaScreen />);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function clickTab(label: string) {
  const tab = Array.from(container.querySelectorAll('[role="tab"]')).find((item) =>
    item.textContent?.includes(label),
  ) as HTMLButtonElement | undefined;
  expect(tab, `aba ${label}`).toBeDefined();
  await act(async () => tab!.click());
}

beforeEach(() => {
  vi.clearAllMocks();
  escondidas.clear();
  mocks.roles = ["pastor"];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

describe("CentralCelulaScreen — sugestões de vínculo", () => {
  it("mantém seção neutra para 404 na coleção de sugestões e preserva contadores, dados e abas", async () => {
    const calls = stubApi();
    await renderScreen();

    expect(calls).toContain("/cell-central/visit-cell-suggestions");
    const suggestions = container.querySelector('section[aria-label="Sugestões de vínculo por visita"]');
    expect(suggestions).not.toBeNull();
    expect(suggestions?.querySelector('[role="alert"]')).toBeNull();
    expect(suggestions?.querySelector('[role="status"]')?.textContent).toContain("indisponíveis nesta versão");
    expect(container.textContent).not.toContain("Not Found");

    // Dados e contadores do dashboard continuam visíveis.
    expect(container.textContent).toContain("1 pendência na lista. 3 no total da igreja.");
    expect(container.textContent).toContain("Célula Beta");
    expect(container.textContent).toContain("Totais da igreja");

    // Navegação entre abas segue intacta.
    await clickTab("Solicitações");
    expect(container.textContent).toContain("Decisões de solicitações");
    await clickTab("Avisos");
    expect(container.textContent).toContain("Avisos da central");
    await clickTab("Materiais");
    expect(container.textContent).toContain("Materiais de apoio");
    await clickTab("Hoje");
    expect(container.textContent).toContain("Célula Beta");
  });

  it("não mascara erro 403 ou 500 real de /cell-central/dashboard mesmo com sugestões em 404", async () => {
    stubApi({
      "/cell-central/dashboard": { status: 500, body: { detail: "Falha no painel da central." } },
    });
    await renderScreen();

    const suggestions = container.querySelector('section[aria-label="Sugestões de vínculo por visita"]');
    expect(suggestions?.querySelector('[role="alert"]')).toBeNull();
    expect(suggestions?.querySelector('[role="status"]')?.textContent).toContain("indisponíveis nesta versão");

    const alerts = Array.from(container.querySelectorAll('[role="alert"]'));
    expect(alerts.some((node) => node.textContent?.includes("Falha no painel da central."))).toBe(true);
  });

  it("não mascara erro 403 ou 500 da própria coleção de sugestões", async () => {
    stubApi({
      "/cell-central/visit-cell-suggestions": { status: 403, body: { detail: "Sem permissão para sugestões." } },
    });
    await renderScreen();

    const suggestions = container.querySelector('section[aria-label="Sugestões de vínculo por visita"]');
    expect(suggestions?.querySelector('[role="alert"]')?.textContent).toContain("Sem permissão para sugestões.");
    expect(suggestions?.textContent).not.toContain("indisponíveis nesta versão");
  });

  it("preserva Acesso restrito para líder de célula sem consultar sugestões", async () => {
    mocks.roles = ["lider_celula"];
    const calls = stubApi();
    await renderScreen();

    expect(container.textContent).toContain("Acesso restrito");
    expect(calls).not.toContain("/cell-central/visit-cell-suggestions");
    expect(calls).not.toContain("/cell-central/dashboard");
  });

  it("preserva resposta positiva 200 futura da coleção de sugestões na Central", async () => {
    stubApi({
      "/cell-central/visit-cell-suggestions": {
        status: 200,
        body: {
          items: [
            {
              pessoa_id: "p-futuro",
              pessoa_nome: "Visitante Futuro",
              evento_id: "ev-1",
              celula_id: "c1",
              celula_nome: "Célula Beta",
              data_ocorrencia: "2026-10-16T19:00:00Z",
              revision: "rev-1",
              blocked_reason: null,
              already_linked: false,
            },
          ],
          page: 1,
          page_size: 20,
          total: 1,
        },
      },
    });
    await renderScreen();

    const suggestions = container.querySelector('section[aria-label="Sugestões de vínculo por visita"]');
    expect(suggestions?.textContent).toContain("Visitante Futuro");
    expect(suggestions?.textContent).toContain("Sugestão pendente de confirmação");
    expect(suggestions?.querySelector('[role="alert"]')).toBeNull();
    expect(suggestions?.textContent).not.toContain("indisponíveis nesta versão");
  });

  it.each(["pastor", "admin"])("escondidas (%s): não aparecem nem são consultadas, e a Central continua", async (papel) => {
    escondidas.add("sugestoesPorVisita");
    mocks.roles = [papel];
    const calls = stubApi();
    await renderScreen();

    expect(container.querySelector('section[aria-label="Sugestões de vínculo por visita"]')).toBeNull();
    expect(container.textContent).not.toContain("Sugestões de vínculo");
    expect(calls).not.toContain("/cell-central/visit-cell-suggestions");
    expect(container.textContent).toContain("1 pendência na lista. 3 no total da igreja.");
    expect(container.textContent).toContain("Célula Beta");
  });
});
