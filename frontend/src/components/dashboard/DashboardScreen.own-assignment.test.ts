// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { type WorkItem } from "@/lib/dashboard-api";

const authState = vi.hoisted(() => ({
  roles: ["lider_celula"] as string[],
  appUserId: "u1" as string | undefined,
  nome: "Pessoa Teste",
  chatNome: null as string | null,
  expireSession: vi.fn(),
}));

const apiMock = vi.hoisted(() => ({
  authedFetch: vi.fn(),
  fetchWorkQueuePage: vi.fn(),
  fetchRemainingWorkQueuePages: vi.fn(),
  fetchTeamLookup: vi.fn(),
  fetchCells: vi.fn(),
  fetchOverview: vi.fn(),
  clearAuthedResponseCache: vi.fn(),
  linkCell: vi.fn(),
  queueAction: vi.fn(),
  resolveQueueItem: vi.fn(),
  queueFonovisita: vi.fn(),
  sendInternalMessage: vi.fn(),
  fetchEvents: vi.fn(),
  getCentralDashboard: vi.fn(),
  getLedCellsTodayContext: vi.fn(),
  getNextMeeting: vi.fn(),
  getMyNotices: vi.fn(),
  listNotices: vi.fn(),
}));

/** Partes escondidas neste teste. Vazio = todas à mostra. */
const escondidas = vi.hoisted(() => new Set<string>());
vi.mock("@/lib/hidden-features", () => ({ isHidden: (parte: string) => escondidas.has(parte) }));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    token: "tok-1",
    user: {
      appUserId: authState.appUserId,
      nome: authState.nome,
      chatNome: authState.chatNome,
      roles: authState.roles,
    },
    expireSession: authState.expireSession,
  }),
}));

vi.mock("@/lib/permissions-context", () => ({
  usePermissions: () => ({ matrix: undefined }),
}));

vi.mock("@/lib/use-hash-route", () => ({
  useHashRoute: () => ["dashboard", vi.fn()],
}));

vi.mock("@/lib/dashboard-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dashboard-api")>();
  return {
    ...actual,
    authedFetch: apiMock.authedFetch,
    fetchWorkQueuePage: apiMock.fetchWorkQueuePage,
    fetchRemainingWorkQueuePages: apiMock.fetchRemainingWorkQueuePages,
    fetchTeamLookup: apiMock.fetchTeamLookup,
    fetchCells: apiMock.fetchCells,
    fetchOverview: apiMock.fetchOverview,
    clearAuthedResponseCache: apiMock.clearAuthedResponseCache,
    linkCell: apiMock.linkCell,
    queueAction: apiMock.queueAction,
    resolveQueueItem: apiMock.resolveQueueItem,
    queueFonovisita: apiMock.queueFonovisita,
    sendInternalMessage: apiMock.sendInternalMessage,
  };
});

vi.mock("@/lib/cell-central-api", () => ({ getDashboard: apiMock.getCentralDashboard }));

vi.mock("@/lib/events-api", () => ({
  fetchUpcomingEvents: apiMock.fetchEvents,
}));

vi.mock("@/lib/cells-api", () => ({
  getLedCellsTodayContext: apiMock.getLedCellsTodayContext,
  getNextMeeting: apiMock.getNextMeeting,
}));

vi.mock("@/lib/cell-notices-api", () => ({
  getMyNotices: apiMock.getMyNotices,
  listNotices: apiMock.listNotices,
}));

const { DashboardScreen } = await import("./DashboardScreen");

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const workItem: WorkItem = {
  id: "q1",
  tipo: "visitante",
  titulo: "Conectar Pessoa Teste a uma célula",
  contexto: "Nova pessoa",
  status: "pendente",
  pessoaId: "p1",
  responsavelId: null,
  prioridade: 1,
  canMessage: true,
  prazo: new Date(Date.now() + 3600e3).toISOString(),
};

let container: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderScreen() {
  act(() => root.render(h(DashboardScreen)));
  await flush();
}

beforeEach(() => {
  escondidas.clear();
  authState.roles = ["lider_celula"];
  authState.appUserId = "u1";
  authState.nome = "Pessoa Teste";
  authState.chatNome = null;
  authState.expireSession.mockClear();
  for (const mock of Object.values(apiMock)) mock.mockReset();
  apiMock.authedFetch.mockResolvedValue(Response.json({}, { status: 404 }));

  apiMock.fetchWorkQueuePage.mockResolvedValue({
    items: [workItem],
    page: 1,
    pageSize: 25,
    total: 1,
  });
  apiMock.fetchRemainingWorkQueuePages.mockResolvedValue({ items: [], total: 1 });
  apiMock.fetchTeamLookup.mockResolvedValue({
    items: [],
    page: 1,
    pageSize: 100,
    total: 0,
  });
  apiMock.fetchCells.mockResolvedValue({
    items: [{ id: "c1", nome: "Célula Centro", liderId: "l1", ativo: true }],
    page: 1,
    pageSize: 100,
    total: 1,
  });
  apiMock.fetchOverview.mockResolvedValue({
    scope: "igreja",
    total: 0,
    decisoesJesus: 0,
    celulasAtivas: 0,
    lideresCelula: 0,
    semInteresse: 0,
    porTipo: {},
    porEtapa: {},
  });
  apiMock.fetchEvents.mockResolvedValue({
    items: [],
    page: 1,
    pageSize: 200,
    total: 0,
  });
  apiMock.getCentralDashboard.mockResolvedValue({
    relatorios_pendentes: 3, solicitacoes_aguardando: 2, celulas_com_alerta: 1,
    multiplicacoes_pendentes: 1, avisos_recentes: 0, materiais_recentes: 0,
  });
  apiMock.getNextMeeting.mockResolvedValue({ meeting: null });
  apiMock.getLedCellsTodayContext.mockResolvedValue({ cells: [], meeting: null });
  apiMock.getMyNotices.mockResolvedValue([]);
  apiMock.listNotices.mockResolvedValue({
    items: [],
    page: 1,
    page_size: 50,
    total: 0,
  });
  apiMock.linkCell.mockResolvedValue(undefined);

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});


it.each([
  ["lider_celula", false],
  ["admin", true],
  ["pastor", true],
  ["lider_g12", true],
  ["lider_consol", true],
] as const)("preserva o rótulo esperado para %s", async (role, loadsTeam) => {
  authState.roles = [role];
  apiMock.fetchWorkQueuePage.mockResolvedValue({
    items: [
      { ...workItem, id: "propria", responsavelId: "u1" },
      { ...workItem, id: "alheia", responsavelId: "u2" },
      workItem,
    ],
    page: 1, pageSize: 25, total: 3,
  });

  await renderScreen();

  expect(apiMock.fetchTeamLookup).toHaveBeenCalledTimes(loadsTeam ? 1 : 0);
  expect([...container.querySelectorAll("#dashboard-work-queue [role=list]")]
    .map((group) => group.getAttribute("aria-label"))).toEqual([
    loadsTeam ? "Responsável não identificado" : "Você", "Responsável não identificado", "Não atribuído",
  ]);
  const queueText = container.querySelector("#dashboard-work-queue")?.textContent;
  if (loadsTeam) expect(queueText).not.toContain("Responsável: Você");
  else expect(queueText)
    .toContain("Responsável: Você");
});

it("preserva o rótulo de responsável desconhecido quando falta a identidade da conta", async () => {
  authState.appUserId = undefined;
  apiMock.fetchWorkQueuePage.mockResolvedValue({
    items: [{ ...workItem, responsavelId: "u1" }],
    page: 1, pageSize: 25, total: 1,
  });

  await renderScreen();

  expect(container.querySelector("#dashboard-work-queue [role=list]")?.getAttribute("aria-label"))
    .toBe("Responsável não identificado");
  expect(apiMock.fetchTeamLookup).not.toHaveBeenCalled();
});

it.each([
  ["celula", 2, "2 relatórios pendentes em Minha Célula"],
  ["celula", 0, undefined],
  ["celula", undefined, undefined],
  ["igreja", 2, undefined],
] as const)("mostra o atalho conforme escopo %s e total %s", async (scope, total, label) => {
  const overview = await apiMock.fetchOverview();
  apiMock.fetchOverview.mockClear().mockResolvedValue({ ...overview, scope, relatoriosPendentes: total });

  await renderScreen();

  const link = container.querySelector('.dh-hero-actions a[href="#minha-celula"]');
  expect(link?.textContent ?? undefined).toBe(label);
});

it.each([
  [200, { pendentes: 2, atrasados: 1, sem_horario: 1 }, /2 relatórios pendentes.*1 em atraso.*sem horário/],
  [200, { pendentes: 0, atrasados: 0, sem_horario: 1 }, /Horário de reunião a definir/],
  [200, { pendentes: 0, atrasados: 0, sem_horario: 0 }, null],
  [403, {}, null],
] as const)("usa a leitura autorizada de Hoje (%s, %j)", async (status, data, label) => {
  apiMock.authedFetch.mockImplementation((_token, path) => Promise.resolve(
    path.startsWith("/dashboard/today-reports") ? Response.json(data, { status }) : Response.json({}, { status: 404 }),
  ));
  const overview = await apiMock.fetchOverview();
  apiMock.fetchOverview.mockResolvedValue({ ...overview, scope: "celula", relatoriosPendentes: 9 });

  await renderScreen();

  const link = container.querySelector(".dh-hero-actions a[href=\"#minha-celula\"]");
  if (label) expect(link?.textContent).toMatch(label);
  else expect(link).toBeNull();
});
