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

const lead = () => container.querySelector(".dh-lead")?.textContent;
const filaVazia = () => container.querySelector(".dh-workboard .ds-empty")?.textContent;
const atalhoDosRelatorios = () => container.querySelector('.dh-hero-actions a[href="#minha-celula"]');
const SEM_NADA = "Nenhuma ação da sua célula pendente agora.";

function comRelatorios(data: unknown, status = 200) {
  apiMock.authedFetch.mockImplementation((_token, path) => Promise.resolve(
    path.startsWith("/dashboard/today-reports") ? Response.json(data, { status }) : Response.json({}, { status: 404 }),
  ));
}

function comFilaVazia() {
  apiMock.fetchWorkQueuePage.mockResolvedValue({ items: [], page: 1, pageSize: 25, total: 0 });
  apiMock.fetchRemainingWorkQueuePages.mockResolvedValue({ items: [], total: 0 });
}

it.each([
  ["celula", 2, "2 relatórios pendentes"],
  ["celula", 1, "1 relatório pendente"],
  ["celula", 0, undefined],
  ["celula", undefined, undefined],
  ["igreja", 2, undefined],
] as const)("mostra o atalho conforme escopo %s e total %s", async (scope, total, label) => {
  const overview = await apiMock.fetchOverview();
  apiMock.fetchOverview.mockClear().mockResolvedValue({ ...overview, scope, relatoriosPendentes: total });

  await renderScreen();

  expect(atalhoDosRelatorios()?.textContent ?? undefined).toBe(label);
});

// O servidor separa "sem horário" de "pendente"; para o líder é a mesma tarefa: enviar o relatório.
it.each([
  [{ pendentes: 2, atrasados: 1, sem_horario: 1 }, "3 relatórios pendentes", "3 relatórios da célula, 1 em atraso."],
  [{ pendentes: 1, atrasados: 0, sem_horario: 0 }, "1 relatório pendente", "1 relatório da célula."],
  [{ pendentes: 0, atrasados: 0, sem_horario: 1 }, "1 relatório pendente", "1 relatório da célula."],
  [{ pendentes: 12, atrasados: 12, sem_horario: 3 }, "15 relatórios pendentes", "15 relatórios da célula, 12 em atraso."],
] as const)("com relatório pendente e fila vazia, a tela inteira diz a mesma coisa: %j", async (data, botao, frase) => {
  comFilaVazia();
  comRelatorios(data);

  await renderScreen();

  expect(atalhoDosRelatorios()?.textContent).toBe(botao);
  expect(lead()).toBe(`Cuidados que precisam de você: ${frase}`);
  expect(filaVazia()).toBe("Nenhuma outra ação pendente.Os relatórios da célula são enviados em Minha Célula.");
  expect(container.textContent).not.toContain(SEM_NADA);
  expect(container.textContent).not.toContain("Fila zerada.");
  // O número já está no botão: a linha do resumo não o repete com outra conta.
  expect(container.querySelector(".dh-summary")?.textContent).not.toContain("Relatórios pendentes");
});

it("soma as pendências da fila e os relatórios na mesma frase", async () => {
  comRelatorios({ pendentes: 2, atrasados: 1, sem_horario: 1 });

  await renderScreen();

  expect(lead()).toBe("Cuidados que precisam de você: 1 pendência e 3 relatórios da célula, 1 em atraso.");
});

it("sem relatório e sem fila, continua dizendo que não há nada pendente", async () => {
  comFilaVazia();
  comRelatorios({ pendentes: 0, atrasados: 0, sem_horario: 0 });

  await renderScreen();

  expect(atalhoDosRelatorios()).toBeNull();
  expect(lead()).toBe(SEM_NADA);
  expect(filaVazia()).toBe(`Fila zerada.${SEM_NADA}`);
});

it("não afirma que está tudo em dia antes de conferir os relatórios", async () => {
  comFilaVazia();
  let responder = (_: Response) => {};
  const espera = new Promise<Response>((resolve) => { responder = resolve; });
  apiMock.authedFetch.mockImplementation((_token, path) =>
    path.startsWith("/dashboard/today-reports") ? espera : Promise.resolve(Response.json({}, { status: 404 })));

  await renderScreen();
  expect(container.textContent).not.toContain(SEM_NADA);
  expect(filaVazia()).toBe("Fila zerada.");

  responder(Response.json({ pendentes: 1, atrasados: 1, sem_horario: 0 }));
  await flush();
  expect(lead()).toBe("Cuidados que precisam de você: 1 relatório da célula, 1 em atraso.");
});

it("se a leitura dos relatórios falha, diz que não conferiu em vez de dizer que não há nada", async () => {
  comFilaVazia();
  comRelatorios({}, 403);
  const overview = await apiMock.fetchOverview();
  apiMock.fetchOverview.mockResolvedValue({ ...overview, scope: "celula", relatoriosPendentes: 9 });

  await renderScreen();

  expect(atalhoDosRelatorios()).toBeNull();
  expect(lead()).toBe("Não foi possível conferir os relatórios da célula agora.");
  expect(filaVazia()).toBe("Fila zerada.");
});
