// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionExpiredError } from "@/lib/api";
import { ApiError, StaleItemError, type WorkItem } from "@/lib/dashboard-api";

const authState = vi.hoisted(() => ({
  roles: ["admin"] as string[],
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
      appUserId: "u1",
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

async function renderScreen() {
  act(() => root.render(h(DashboardScreen)));
  await flush();
}

function buttonWithText(text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(
    (button) => button.textContent?.replace(/\s+/g, " ").trim() === text,
  );
}

function digitar(campo: HTMLTextAreaElement, texto: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(campo, texto);
    campo.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  escondidas.clear();
  authState.roles = ["admin"];
  authState.nome = "Pessoa Teste";
  authState.chatNome = null;
  authState.expireSession.mockClear();
  for (const mock of Object.values(apiMock)) mock.mockReset();
  apiMock.authedFetch.mockResolvedValue(Response.json({}, { status: 503 }));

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

describe("DashboardScreen — autorização para conectar à célula", () => {
  const allowedRoleCases: Array<[label: string, roles: string[]]> = [
    ["admin", ["admin"]],
    ["pastor", ["pastor"]],
    ["papéis acumulados", ["membro", "lider_celula", "pastor"]],
  ];

  it.each(allowedRoleCases)("libera a capacidade para %s", async (_label, roles) => {
    authState.roles = roles;
    await renderScreen();

    expect(apiMock.fetchCells).toHaveBeenCalledTimes(1);
    expect(apiMock.fetchCells).toHaveBeenCalledWith("tok-1");
    expect(buttonWithText("Conectar à célula")).toBeDefined();
  });

  const blockedRoleCases: Array<
    [role: string, keepsQueue: boolean, canAssignQueue: boolean]
  > = [
    ["lider_g12", true, true],
    ["lider_consol", true, true],
    ["lider_celula", true, false],
    ["lider_mult", false, false],
    ["operador", false, false],
    ["membro", false, false],
  ];

  it.each(blockedRoleCases)(
    "bloqueia a capacidade para %s",
    async (role, keepsQueue, canAssignQueue) => {
      authState.roles = [role];
      await renderScreen();

      expect(apiMock.fetchCells).not.toHaveBeenCalled();
      expect(apiMock.fetchTeamLookup).toHaveBeenCalledTimes(canAssignQueue ? 1 : 0);
      expect(buttonWithText("Conectar à célula")).toBeUndefined();
      if (keepsQueue) {
        expect(buttonWithText("Assumir")).toBeDefined();
        expect(buttonWithText("Atribuir") !== undefined).toBe(canAssignQueue);
        expect(buttonWithText("Anotação")).toBeDefined();
      }
    },
  );

  it.each([
    ["admin", ["admin"], true, true],
    ["líder de célula", ["lider_celula"], false, false],
  ] as Array<
    [label: string, roles: string[], includesCells: boolean, includesTeam: boolean]
  >)(
    "invalida o cache correto no retry para %s",
    async (_label, roles, includesCells, includesTeam) => {
      authState.roles = roles;
      await renderScreen();

      act(() => {
        buttonWithText("Atualizar")?.dispatchEvent(
          new MouseEvent("click", { bubbles: true }),
        );
      });
      await flush();

      const expectedPaths = [
        "/work-queue",
        ...(includesTeam ? ["/team/lookup?"] : []),
        ...(includesCells ? ["/cells?"] : []),
        "/dashboard/overview",
      ];
      expect(apiMock.clearAuthedResponseCache).toHaveBeenCalledWith(
        "tok-1",
        expectedPaths,
      );
    },
  );

  it("remove e não restaura modal residual após revogação", async () => {
    await renderScreen();

    act(() => {
      buttonWithText("Conectar à célula")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();

    authState.roles = ["lider_celula"];
    await renderScreen();

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(buttonWithText("Conectar à célula")).toBeUndefined();
    expect(apiMock.fetchCells).toHaveBeenCalledTimes(1);
    expect(apiMock.linkCell).not.toHaveBeenCalled();

    authState.roles = ["admin"];
    await renderScreen();

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(buttonWithText("Conectar à célula")).toBeDefined();
    expect(apiMock.fetchCells).toHaveBeenCalledTimes(2);
  });
});

describe("DashboardScreen — navegação semântica", () => {
  it("prefere o nome de conversa e remove títulos pastorais da saudação", async () => {
    authState.nome = "Pastor Daniel Oliveira";
    authState.chatNome = "Pr. Daniel";

    await renderScreen();

    expect(container.querySelector(".dh-title")?.textContent).toMatch(
      /^(Bom dia|Boa tarde|Boa noite), Daniel$/,
    );
  });

  it("expõe resumo, Jornada e agente como links hash reais", async () => {
    authState.roles = ["admin"];
    await renderScreen();
    await flush();

    expect(container.querySelector('a.dh-summary-row[href="#ganhar"]')).not.toBeNull();
    expect(container.querySelector('a.dh-journey-row[href="#ganhar"]')).not.toBeNull();
    expect(container.querySelector('a.dh-journey-cta[href="#agente"]')).not.toBeNull();
  });
});

describe("DashboardScreen — relatórios pendentes no resumo", () => {
  const resumo = {
    scope: "igreja",
    total: 0,
    decisoesJesus: 0,
    celulasAtivas: 0,
    lideresCelula: 0,
    semInteresse: 0,
    porTipo: {},
    porEtapa: {},
  };

  async function linhaDosRelatorios() {
    await renderScreen();
    const linha = [...container.querySelectorAll(".dh-summary-row")].find(
      (row) => row.querySelector(".dh-summary-label")?.textContent === "Relatórios pendentes",
    );
    expect(linha, "o resumo deve ter a linha dos relatórios").toBeDefined();
    return {
      numero: linha!.querySelector(".dh-summary-val")?.textContent,
      explicacao: linha!.querySelector(".dh-summary-hint")?.textContent,
    };
  }

  it.each([[3], [0]])("mostra as reuniões sem relatório que o servidor contou: %i", async (contagem) => {
    // A pendência da fila é outra coisa: não entra na conta.
    apiMock.fetchWorkQueuePage.mockResolvedValue({
      items: [{ ...workItem, tipo: "relatorio" }],
      page: 1,
      pageSize: 25,
      total: 1,
    });
    apiMock.fetchOverview.mockResolvedValue({ ...resumo, relatoriosPendentes: contagem });

    expect(await linhaDosRelatorios()).toEqual({
      numero: String(contagem),
      explicacao: "reuniões sem relatório enviado",
    });
  });

  it("se o servidor ainda não conta, mostra traço em vez de um zero falso", async () => {
    apiMock.fetchOverview.mockResolvedValue(resumo);

    expect((await linhaDosRelatorios()).numero).toBe("—");
  });
});

describe("DashboardScreen — autorização para atribuir fila", () => {
  const allowedRoleCases: Array<[label: string, roles: string[]]> = [
    ["admin", ["admin"]],
    ["pastor", ["pastor"]],
    ["líder G12", ["lider_g12"]],
    ["líder de consolidação", ["lider_consol"]],
    ["papéis acumulados", ["membro", "lider_celula", "lider_consol"]],
  ];

  it.each(allowedRoleCases)("libera atribuição para %s", async (_label, roles) => {
    authState.roles = roles;
    await renderScreen();

    expect(buttonWithText("Atribuir")).toBeDefined();
    expect(buttonWithText("Assumir")).toBeDefined();
  });

  it.each([
    ["lider_celula", true],
    ["lider_mult", false],
    ["operador", false],
    ["membro", false],
  ] as Array<[role: string, keepsQueue: boolean]>)(
    "bloqueia atribuição para %s",
    async (role, keepsQueue) => {
      authState.roles = [role];
      await renderScreen();

      expect(buttonWithText("Atribuir")).toBeUndefined();
      if (keepsQueue) expect(buttonWithText("Assumir")).toBeDefined();
      expect(apiMock.queueAction).not.toHaveBeenCalled();
    },
  );

  it("remove e não restaura modal assign após revogação", async () => {
    authState.roles = ["lider_g12"];
    await renderScreen();

    act(() => {
      buttonWithText("Atribuir")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();

    authState.roles = ["lider_celula"];
    await renderScreen();

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(buttonWithText("Atribuir")).toBeUndefined();
    expect(buttonWithText("Assumir")).toBeDefined();
    expect(apiMock.queueAction).not.toHaveBeenCalled();

    authState.roles = ["lider_g12"];
    await renderScreen();

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(buttonWithText("Atribuir")).toBeDefined();
  });

  it("picker mostra somente destinos elegíveis e nunca exibe e-mail", async () => {
    apiMock.fetchTeamLookup.mockResolvedValue({
      items: [
        {
          usuarioId: "u-pastor",
          nome: "Pastor Elegível",
          email: "privado@example.com",
          status: null,
          papeis: ["pastor"],
          pessoaId: "p-pastor",
          tiposFila: ["visitante", "atendimento", "relatorio", "conectar_celula", "fonovisita"],
        },
        {
          usuarioId: "u-membro",
          nome: "Membro Inelegível",
          email: "nao-exibir@example.com",
          status: null,
          papeis: ["membro"],
          pessoaId: "p-membro",
          tiposFila: [],
        },
      ],
      page: 1,
      pageSize: 100,
      total: 2,
    });
    await renderScreen();

    act(() => buttonWithText("Atribuir")?.click());

    const pickerText = container.querySelector(".dh-picker")?.textContent ?? "";
    expect(pickerText).toContain("Pastor Elegível");
    expect(pickerText).toContain("Pastor");
    expect(pickerText).not.toContain("Membro Inelegível");
    expect(pickerText).not.toContain("@example.com");
  });

  it("move o foco para a fila mesmo se o modal fechar durante a atribuição", async () => {
    const assignment = deferred<{ status: string; responsavelId: string }>();
    apiMock.fetchWorkQueuePage.mockResolvedValue({
      items: [
        { ...workItem, responsavelId: "u1", status: "assumido" },
        {
          ...workItem,
          id: "q2",
          titulo: "Outra ação sob cuidado",
          responsavelId: "u1",
          status: "assumido",
        },
      ],
      page: 1,
      pageSize: 25,
      total: 2,
    });
    apiMock.fetchTeamLookup.mockResolvedValue({
      items: [
        {
          usuarioId: "u2",
          nome: "Pastor Dois",
          email: "pastor2@example.com",
          status: null,
          papeis: ["pastor"],
          pessoaId: "p2",
          tiposFila: [
            "visitante",
            "atendimento",
            "relatorio",
            "conectar_celula",
            "fonovisita",
          ],
        },
      ],
      page: 1,
      pageSize: 100,
      total: 1,
    });
    apiMock.queueAction.mockReturnValue(assignment.promise);
    await renderScreen();

    act(() => buttonWithText("Meus")?.click());
    act(() =>
      (
        container.querySelector(
          '[aria-label="Trocar responsável: Conectar Pessoa Teste a uma célula"]',
        ) as HTMLButtonElement | null
      )?.click(),
    );
    act(() =>
      (container.querySelector(".dh-picker-row") as HTMLButtonElement | null)?.click(),
    );
    await flush();
    act(() =>
      (container.querySelector(".ds-dialog-close") as HTMLButtonElement | null)?.click(),
    );
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    const assignmentButtons = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '[aria-label^="Trocar responsável:"]',
      ),
    ];
    expect(assignmentButtons).toHaveLength(2);
    expect(assignmentButtons.every((button) => button.disabled)).toBe(true);
    act(() => assignmentButtons[1]?.click());
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    assignment.resolve({ status: "assumido", responsavelId: "u2" });
    await flush();

    expect(container.textContent).not.toContain(workItem.titulo);
    expect(container.textContent).toContain("Outra ação sob cuidado");
    expect(document.activeElement).toBe(
      container.querySelector("#dashboard-queue-title"),
    );
    act(() => buttonWithText("Todos")?.click());
    expect(container.querySelectorAll('[data-q="q1"]')).toHaveLength(1);
    expect(container.querySelector('[data-q="q1"]')?.closest('[role="list"]')?.getAttribute("aria-label")).toBe("Pastor Dois");
  });
});

describe("DashboardScreen — trocar o responsável", () => {
  const pessoaDaEquipe = (usuarioId: string, nome: string) => ({
    usuarioId,
    nome,
    email: `${usuarioId}@example.com`,
    status: null,
    papeis: ["lider_celula"],
    pessoaId: null,
    tiposFila: ["visitante"],
  });

  beforeEach(() => {
    apiMock.fetchWorkQueuePage.mockResolvedValue({
      items: [{ ...workItem, responsavelId: "u2", status: "assumido" }],
      page: 1,
      pageSize: 25,
      total: 1,
    });
    apiMock.fetchTeamLookup.mockResolvedValue({
      items: [pessoaDaEquipe("u2", "Nina Exemplo"), pessoaDaEquipe("u3", "Lucas Exemplo")],
      page: 1,
      pageSize: 100,
      total: 2,
    });
  });

  it.each([["admin"], ["pastor"]])("%s passa a outra pessoa uma pendência que já tem dono", async (papel) => {
    authState.roles = [papel];
    apiMock.queueAction.mockResolvedValue({ status: "assumido", itemId: "q1", responsavelId: "u3" });
    await renderScreen();
    expect(container.querySelector('[data-q="q1"]')?.textContent).toContain("Em atendimento por: Nina Exemplo");

    act(() => buttonWithText("Trocar responsável")!.click());
    const janela = container.querySelector('[role="dialog"]')!;
    expect(document.getElementById(janela.getAttribute("aria-labelledby")!)?.textContent).toBe("Trocar responsável");
    act(() =>
      [...janela.querySelectorAll<HTMLButtonElement>(".dh-picker-row")]
        .find((linha) => linha.textContent?.includes("Lucas Exemplo"))!
        .click(),
    );
    await flush();

    expect(apiMock.queueAction).toHaveBeenCalledExactlyOnceWith("tok-1", "q1", "assign", "u3");
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector(".ds-toast-region")?.textContent).toContain("Atribuído a Lucas Exemplo.");
    expect(container.querySelector('[data-q="q1"]')?.textContent).toContain("Em atendimento por: Lucas Exemplo");
  });

  // O servidor só deixa pastor e administrador tirar a pendência de quem está com ela.
  it.each([["lider_g12"], ["lider_consol"]])("%s não recebe a promessa de trocar", async (papel) => {
    authState.roles = [papel];
    await renderScreen();

    expect(buttonWithText("Trocar responsável")).toBeUndefined();
    expect(buttonWithText("Atribuir")).toBeDefined();
  });

  it("sem responsável, a janela continua 'Atribuir responsável'", async () => {
    apiMock.fetchWorkQueuePage.mockResolvedValue({ items: [workItem], page: 1, pageSize: 25, total: 1 });
    await renderScreen();

    act(() => buttonWithText("Atribuir")!.click());

    const janela = container.querySelector('[role="dialog"]')!;
    expect(document.getElementById(janela.getAttribute("aria-labelledby")!)?.textContent).toBe("Atribuir responsável");
  });
});

describe("DashboardScreen — anotação interna da fila", () => {
  // O servidor só guarda a anotação na conversa: ninguém recebe nada.
  const PROMESSA_DE_ENVIO = /whatsapp|número oficial|enviar|será enviada|mensagem/i;

  async function abrirAnotacao() {
    await renderScreen();
    act(() => buttonWithText("Anotação")?.click());
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog, "a janela da anotação deve abrir").not.toBeNull();
    return { dialog: dialog!, campo: dialog!.querySelector("textarea")! };
  }

  async function registrar(texto: string) {
    const { dialog, campo } = await abrirAnotacao();
    digitar(campo, texto);
    act(() => dialog.querySelector("form")!.requestSubmit());
    await flush();
    return container.querySelector(".ds-toast-region")!;
  }

  it("diz antes de gravar que é interna e que ninguém recebe", async () => {
    const { dialog, campo } = await abrirAnotacao();
    const titulo = document.getElementById(dialog.getAttribute("aria-labelledby")!);
    const ajuda = document.getElementById(campo.getAttribute("aria-describedby")!);

    expect(titulo?.textContent).toBe("Anotação interna");
    expect(campo.labels?.[0]?.textContent).toBe("Anotação");
    expect(ajuda?.textContent).toContain("Ninguém recebe esta anotação: ela fica no histórico da conversa.");
    // O servidor deixa a anotação da equipe fora do que a IA lê.
    expect(ajuda?.textContent).not.toMatch(/\bIA\b/);
    expect(`${dialog.textContent} ${campo.placeholder}`).not.toMatch(PROMESSA_DE_ENVIO);
  });

  it("confirma o registro e que nada foi enviado", async () => {
    apiMock.sendInternalMessage.mockResolvedValue({ status: "sent", messageId: "m1" });

    const avisos = await registrar("  Ligar na sexta  ");

    expect(apiMock.sendInternalMessage).toHaveBeenCalledWith("tok-1", "q1", "Ligar na sexta");
    expect(avisos.querySelector('[role="status"]')?.textContent).toContain(
      "Anotação registrada na conversa. Nada foi enviado.",
    );
    expect(avisos.textContent).not.toMatch(PROMESSA_DE_ENVIO);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("explica a falha como registro e preserva o texto escrito", async () => {
    apiMock.sendInternalMessage.mockRejectedValue(new TypeError("resposta inválida"));

    const avisos = await registrar("Ligar na sexta");

    expect(avisos.querySelector('[role="alert"]')?.textContent).toContain(
      "Não foi possível registrar a anotação.",
    );
    expect(container.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')?.value).toBe("Ligar na sexta");
  });
});

describe("DashboardScreen — de quem é a pendência", () => {
  it.each(["Conectar à célula", "Concluir", "Atribuir", "Anotação"])(
    "a janela de %s diz o nome da pessoa",
    async (acao) => {
      apiMock.fetchWorkQueuePage.mockResolvedValue({
        items: [
          { ...workItem, titulo: "Conectar nova decisao a uma celula", pessoaNome: "Caio Exemplo" },
        ],
        page: 1,
        pageSize: 25,
        total: 1,
      });
      await renderScreen();

      act(() => buttonWithText(acao)!.click());

      const janela = container.querySelector('[role="dialog"]')!;
      expect(document.getElementById(janela.getAttribute("aria-describedby")!)?.textContent).toBe(
        "Conectar nova decisão a uma célula · Caio Exemplo",
      );
    },
  );
});

describe("DashboardScreen — concluir pendência", () => {
  const pendencia = (over: Partial<WorkItem>): WorkItem => ({ ...workItem, ...over });

  function fila(...items: WorkItem[]) {
    apiMock.fetchWorkQueuePage.mockResolvedValue({ items, page: 1, pageSize: 25, total: items.length });
  }

  const naFila = () =>
    [...container.querySelectorAll("[data-q]")].map((linha) => linha.getAttribute("data-q"));
  const janela = () => container.querySelector<HTMLElement>('[role="dialog"]');
  const campo = () => janela()!.querySelector("textarea")!;
  const naJanela = (rotulo: string) =>
    [...janela()!.querySelectorAll("button")].find((botao) => botao.textContent?.trim() === rotulo);

  async function abrir(item: WorkItem, ...outras: WorkItem[]) {
    fila(item, ...outras);
    await renderScreen();
    act(() =>
      container.querySelector<HTMLButtonElement>(`[data-q="${item.id}"] [aria-label^="Concluir: "]`)!.click(),
    );
    expect(janela(), "a janela de concluir deve abrir").not.toBeNull();
  }

  async function concluir(texto: string) {
    digitar(campo(), texto);
    act(() => janela()!.querySelector("form")!.requestSubmit());
    await flush();
  }

  /** A linha sai depois da animação curta. */
  async function esperarSaida() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260));
    });
  }

  it.each([["admin"], ["pastor"]])("%s conclui a pendência de qualquer pessoa", async (papel) => {
    authState.roles = [papel];
    fila(
      pendencia({ id: "livre", responsavelId: null }),
      pendencia({ id: "minha", responsavelId: "u1", status: "assumido" }),
      pendencia({ id: "de-outra", responsavelId: "u2", status: "assumido" }),
    );
    await renderScreen();

    expect(container.querySelectorAll('[aria-label^="Concluir: "]')).toHaveLength(3);
  });

  it.each([["lider_g12"], ["lider_consol"], ["lider_celula"]])(
    "%s conclui só a que está com ele",
    async (papel) => {
      authState.roles = [papel];
      fila(
        pendencia({ id: "livre", responsavelId: null }),
        pendencia({ id: "minha", responsavelId: "u1", status: "assumido" }),
        pendencia({ id: "de-outra", responsavelId: "u2", status: "assumido" }),
      );
      await renderScreen();

      const botoes = [...container.querySelectorAll('[aria-label^="Concluir: "]')];
      expect(botoes.map((botao) => botao.closest("[data-q]")?.getAttribute("data-q"))).toEqual(["minha"]);
    },
  );

  it("pergunta o que foi feito e diz quem vê o texto", async () => {
    await abrir(pendencia({}));

    expect(document.getElementById(janela()!.getAttribute("aria-labelledby")!)?.textContent).toBe("Concluir pendência");
    expect(janela()!.textContent).toContain(workItem.titulo);
    expect(campo().labels?.[0]?.textContent).toBe("O que foi feito?");
    expect(campo().required).toBe(true);
    expect(campo().maxLength).toBe(500);
    const ajuda = document.getElementById(campo().getAttribute("aria-describedby")!)?.textContent;
    expect(ajuda).toContain("Fica anotado na conversa da pessoa, só para a equipe. Nada é enviado a ela.");
    expect(document.activeElement).toBe(campo());
  });

  it("não grava texto vazio", async () => {
    await abrir(pendencia({}));
    expect(naJanela("Concluir")!.disabled).toBe(true);

    await concluir("   ");

    expect(apiMock.resolveQueueItem).not.toHaveBeenCalled();
    expect(janela()).not.toBeNull();
  });

  it("sem pessoa na pendência, não promete anotação na conversa", async () => {
    apiMock.resolveQueueItem.mockResolvedValue({ status: "resolvido", itemId: "q1", responsavelId: null });
    await abrir(pendencia({ pessoaId: null }));

    expect(janela()!.textContent).toContain("Fica guardado na pendência, só para a equipe.");
    expect(janela()!.textContent).not.toContain("conversa");

    await concluir("Relatório recebido em papel.");
    expect(container.querySelector(".ds-toast-region")?.textContent).toContain("Pendência concluída.");
    expect(container.querySelector(".ds-toast-region")?.textContent).not.toContain("conversa");
  });

  it.each([
    ["conectar_celula", "Concluir não vincula a pessoa à célula."],
    ["fonovisita", "A etapa da fonovisita se confirma em Consolidar."],
  ])("em %s, avisa o que concluir não faz", async (tipo, aviso) => {
    await abrir(pendencia({ tipo }));

    expect(janela()!.querySelector(".ds-banner--warning")?.textContent).toContain(aviso);
  });

  it.each(["visitante", "atendimento", "relatorio"])("em %s, não há aviso a dar", async (tipo) => {
    await abrir(pendencia({ tipo }));

    expect(janela()!.querySelector(".ds-banner")).toBeNull();
  });

  it("grava, tira da lista, baixa o número e devolve o foco à fila", async () => {
    apiMock.resolveQueueItem.mockResolvedValue({ status: "resolvido", itemId: "q1", responsavelId: null });
    await abrir(pendencia({}), pendencia({ id: "q2", titulo: "Outra pendência" }));
    expect(container.querySelector(".dh-queue-count")?.textContent).toBe("2");

    await concluir("  Liguei e ela vem no domingo.  ");

    expect(apiMock.resolveQueueItem).toHaveBeenCalledExactlyOnceWith("tok-1", "q1", "Liguei e ela vem no domingo.");
    expect(janela()).toBeNull();
    expect(container.querySelector('.ds-toast-region [role="status"]')?.textContent).toContain(
      "Pendência concluída. O texto ficou anotado na conversa e nada foi enviado.",
    );
    expect(document.activeElement).toBe(container.querySelector("#dashboard-queue-title"));

    await esperarSaida();
    expect(naFila()).toEqual(["q2"]);
    expect(container.querySelector(".dh-queue-count")?.textContent).toBe("1");
  });

  it("leva junto só o aviso de atraso que nasceu dela, pelo código que a tela não mostra", async () => {
    const [id, outra] = ["aaaaaaaa-0000-4000-8000-000000000001", "aaaaaaaa-0000-4000-8000-000000000009"];
    apiMock.resolveQueueItem.mockResolvedValue({ status: "resolvido", itemId: id, responsavelId: null });
    const aviso = { tipo: "atendimento", titulo: `Escalonamento SLA: ${workItem.titulo}` };
    await abrir(
      pendencia({ id }),
      pendencia({ ...aviso, id: "aviso-dela", contexto: `SLA fonovisita sem resposta do líder (work_queue:${id})` }),
      pendencia({ ...aviso, id: "aviso-de-outra", contexto: `SLA fonovisita sem resposta do líder (work_queue:${outra})` }),
    );
    expect(container.textContent).toContain("SLA fonovisita sem resposta do líder");
    expect(container.textContent).not.toContain("work_queue");

    await concluir("Conversamos na igreja.");
    await esperarSaida();

    expect(naFila()).toEqual(["aviso-de-outra"]);
    expect(container.querySelector(".dh-queue-count")?.textContent).toBe("1");
  });

  it("em conectar_celula, leva também o aviso da consolidação da mesma pessoa", async () => {
    apiMock.resolveQueueItem.mockResolvedValue({ status: "resolvido", itemId: "q1", responsavelId: null });
    const aviso = {
      tipo: "atendimento",
      titulo: "Escalonamento SLA: Consolidação aguardando conexão",
      contexto: "SLA conexao sem resposta do líder (consolidacao:c1)",
    };
    await abrir(
      pendencia({ tipo: "conectar_celula" }),
      pendencia({ ...aviso, id: "mesma-pessoa" }),
      pendencia({ ...aviso, id: "outra-pessoa", pessoaId: "p2" }),
    );

    await concluir("Ela já participa de uma célula.");
    await esperarSaida();

    expect(naFila()).toEqual(["outra-pessoa"]);
  });

  it.each([
    [403, "Só quem está com a pendência, o pastor ou o administrador pode concluir. Assuma primeiro."],
    [409, "Outra alteração estava em andamento. Tente de novo."],
    [422, "Escreva em poucas palavras o que foi feito."],
  ])("recusa %i: explica na janela e guarda o que a pessoa escreveu", async (status, motivo) => {
    apiMock.resolveQueueItem.mockRejectedValue(new ApiError(status, motivo));
    await abrir(pendencia({}));

    await concluir("Liguei e ela vem no domingo.");

    expect(janela()!.querySelector('[role="alert"]')?.textContent).toContain(motivo);
    expect(campo().value).toBe("Liguei e ela vem no domingo.");
    expect(document.activeElement).toBe(campo());
    expect(naJanela("Concluir")!.disabled).toBe(false);
    expect(naFila()).toEqual(["q1"]);
  });

  it("some com a recusa antiga ao tentar de novo", async () => {
    apiMock.resolveQueueItem.mockRejectedValueOnce(new ApiError(409, "Tente de novo."));
    await abrir(pendencia({}));
    await concluir("Liguei para ela.");
    const segunda = deferred<{ status: string }>();
    apiMock.resolveQueueItem.mockReturnValue(segunda.promise);

    act(() => janela()!.querySelector("form")!.requestSubmit());

    expect(janela()!.querySelector('[role="alert"]')).toBeNull();
    segunda.resolve({ status: "resolvido" });
    await flush();
    expect(janela()).toBeNull();
  });

  it("não fecha no meio da gravação, para não perder o texto", async () => {
    const gravacao = deferred<{ status: string }>();
    apiMock.resolveQueueItem.mockReturnValue(gravacao.promise);
    await abrir(pendencia({}));
    await concluir("Liguei para ela.");

    act(() => janela()!.querySelector<HTMLButtonElement>(".ds-dialog-close")!.click());
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(janela()).not.toBeNull();

    gravacao.reject(new ApiError(403, "Você não pode resolver itens deste tipo"));
    await flush();
    expect(campo().value).toBe("Liguei para ela.");
  });

  it.each([
    [
      "outra pessoa já concluiu",
      new StaleItemError("Item já foi assumido ou resolvido por outro usuário", "resolvido", "u2"),
      "Esta pendência já estava concluída",
    ],
    // O líder de célula só alcança as pendências dele: a que passou para outra pessoa vira 404.
    ["a pendência passou para outra pessoa", new ApiError(404, "Item não encontrado"), "Esta pendência não está mais na sua lista"],
  ])("se %s, tira da lista e deixa o texto para copiar", async (_, recusa, frase) => {
    apiMock.resolveQueueItem.mockRejectedValue(recusa);
    await abrir(pendencia({}), pendencia({ id: "q2", titulo: "Outra pendência" }));

    await concluir("Liguei e ela vem no domingo.");

    expect(naFila()).toEqual(["q2"]);
    expect(container.querySelector(".dh-queue-count")?.textContent).toBe("1");
    expect(janela()!.querySelector('[role="alert"]')?.textContent).toContain(frase);
    // Nada foi gravado: a janela não pode seguir dizendo que o texto fica anotado.
    expect(janela()!.textContent).not.toContain("Fica anotado");
    expect(campo().value).toBe("Liguei e ela vem no domingo.");
    expect(naJanela("Concluir")).toBeUndefined();

    act(() => naJanela("Fechar")!.click());
    expect(janela()).toBeNull();
    expect(document.activeElement).toBe(container.querySelector("#dashboard-queue-title"));
  });

  it("sessão vencida leva ao login, sem recusa na janela", async () => {
    apiMock.resolveQueueItem.mockRejectedValue(new SessionExpiredError());
    await abrir(pendencia({}));

    await concluir("Liguei para ela.");

    expect(authState.expireSession).toHaveBeenCalledOnce();
    expect(janela()!.querySelector('[role="alert"]')).toBeNull();
  });
});

describe("DashboardScreen — composição por responsabilidades", () => {
  it("anuncia a atualização e expõe o estado ocupado no botão", async () => {
    const firstPage = deferred<{
      items: WorkItem[];
      page: number;
      pageSize: number;
      total: number;
    }>();
    apiMock.fetchWorkQueuePage.mockReturnValue(firstPage.promise);

    await renderScreen();

    expect(buttonWithText("Atualizar")?.getAttribute("aria-busy")).toBe("true");
    expect(Array.from(container.querySelectorAll('[role="status"]')).map(node => node.textContent).join(" ")).toContain(
      "Atualizando as informações de hoje.",
    );

    firstPage.resolve({ items: [workItem], page: 1, pageSize: 25, total: 1 });
    await flush();

    expect(buttonWithText("Atualizar")?.hasAttribute("aria-busy")).toBe(false);
    expect(Array.from(container.querySelectorAll('[role="status"]')).map(node => node.textContent).join(" ")).toContain(
      "1 ação disponível.",
    );
  });

  it("mostra Agenda, próxima reunião e avisos reais ao membro sem carregar fila", async () => {
    authState.roles = ["membro"];
    apiMock.fetchEvents.mockResolvedValue({
      items: [
        {
          id: "e1",
          titulo: "Culto de celebração",
          data: "2999-08-12",
          hora: "20:00",
          descricao: null,
          googleEventId: null,
          sincronizado: false,
          status: "confirmado",
        },
      ],
      page: 1,
      pageSize: 200,
      total: 1,
    });
    apiMock.getNextMeeting.mockResolvedValue({
      meeting: {
        id: "r1",
        celula_id: "c1",
        data: "2999-08-13",
        hora: "19:30",
        local: "Bairro Centro",
        tema: "Uma vida com propósito",
        minha_presenca: "nao_confirmou",
      },
    });
    apiMock.getMyNotices.mockResolvedValue([
      {
        id: "a1",
        origem: "igreja",
        escopo: "igreja",
        titulo: "Mutirão solidário",
        conteudo: "Inscrições abertas.",
        publicado_em: "2026-08-11T09:00:00Z",
      },
    ]);

    await renderScreen();

    expect(container.textContent).toContain("Para você");
    expect(container.textContent).toContain("Culto de celebração");
    expect(container.textContent).toContain("Uma vida com propósito");
    expect(container.textContent).toContain("Mutirão solidário");
    expect(container.textContent?.toLowerCase()).not.toContain("fila pastoral");
    expect(apiMock.fetchWorkQueuePage).not.toHaveBeenCalled();
    expect(apiMock.fetchOverview).not.toHaveBeenCalled();
    expect(apiMock.fetchEvents).toHaveBeenCalledWith("tok-1");
    expect(apiMock.getNextMeeting).toHaveBeenCalledWith("tok-1");
    expect(apiMock.getMyNotices).toHaveBeenCalledWith("tok-1");
    expect(apiMock.getLedCellsTodayContext).not.toHaveBeenCalled();
    expect(apiMock.listNotices).not.toHaveBeenCalled();
  });

  it("dá ao operador seus atalhos reais sem tratá-lo como membro ou liderança", async () => {
    authState.roles = ["operador"];

    await renderScreen();

    expect(container.textContent).toContain("Seus atendimentos");
    expect(container.textContent).toContain("Conversas");
    expect(container.textContent).toContain("Ganhar");
    expect(container.textContent).not.toContain("Bem-vindo(a) à sua igreja");
    expect(apiMock.fetchWorkQueuePage).not.toHaveBeenCalled();
    expect(apiMock.fetchEvents).not.toHaveBeenCalled();
    expect(apiMock.getNextMeeting).not.toHaveBeenCalled();
    expect(apiMock.getMyNotices).not.toHaveBeenCalled();
    expect(apiMock.listNotices).toHaveBeenCalledWith("tok-1");
  });

  it("não carrega fila vazia para líder de multiplicação", async () => {
    authState.roles = ["lider_mult"];

    await renderScreen();

    expect(container.textContent).toContain("Sua responsabilidade: Multiplicação");
    expect(container.textContent).toContain("Jornada G12");
    expect(container.textContent).toContain("Enviar");
    expect(apiMock.fetchWorkQueuePage).not.toHaveBeenCalled();
    expect(apiMock.fetchOverview).not.toHaveBeenCalled();
  });

  it.each([
    ["admin", "Ações da igreja", false],
    ["pastor", "Fila pastoral da igreja", true],
    ["lider_g12", "Ações da igreja sob sua responsabilidade", false],
    ["lider_consol", "Ações de consolidação", false],
    ["lider_celula", "Ações sob seus cuidados", false],
  ] as const)("usa linguagem adequada para %s", async (role, heading, maySayPastoral) => {
    authState.roles = [role];

    await renderScreen();

    expect(container.textContent).toContain(heading);
    if (!maySayPastoral) {
      expect(container.textContent?.toLowerCase()).not.toContain("fila pastoral");
    }
  });

  it("compõe papéis acumulados em uma única fila e preserva os demais espaços", async () => {
    authState.roles = ["membro", "lider_celula", "lider_consol"];

    await renderScreen();

    expect(container.textContent).toContain("Ações de consolidação");
    expect(container.textContent).toContain("Minha Célula");
    expect(container.textContent).toContain("Consolidar");
    expect(container.querySelectorAll(".dh-item")).toHaveLength(1);
    expect(apiMock.fetchWorkQueuePage).toHaveBeenCalledTimes(1);
    expect(apiMock.fetchTeamLookup).toHaveBeenCalledTimes(1);
    expect(apiMock.getLedCellsTodayContext).toHaveBeenCalledWith("tok-1");
    expect(apiMock.getNextMeeting).not.toHaveBeenCalled();
  });

  it("usa a célula B liderada, não a célula A onde o líder é membro", async () => {
    authState.roles = ["membro", "lider_celula"];
    apiMock.getNextMeeting.mockResolvedValue({
      meeting: {
        id: "r-a",
        celula_id: "cell-a",
        data: "2999-08-13",
        hora: "18:00",
        local: null,
        tema: "Reunião da célula A",
        minha_presenca: "nao_confirmou",
      },
    });
    apiMock.getLedCellsTodayContext.mockResolvedValue({
      cells: [{ id: "cell-b", nome: "Célula B" }],
      meeting: {
        id: "r-b",
        celula_id: "cell-b",
        data: "2999-08-14",
        hora: "19:30",
        local: null,
        tema: "Célula B: Cuidado que transforma",
        minha_presenca: "nao_confirmou",
      },
    });
    apiMock.listNotices.mockResolvedValue({
      items: [
        {
          id: "church",
          origem: "igreja",
          escopo: "igreja",
          celula_id: null,
          titulo: "Aviso da igreja",
          conteudo: "Para todos.",
          ativo: true,
          publicado_em: "2026-08-11T10:00:00Z",
          notificado_em: null,
        },
        {
          id: "notice-a",
          origem: "celula",
          escopo: "celula",
          celula_id: "cell-a",
          titulo: "Aviso da célula A",
          conteudo: "Não pertence ao contexto liderado.",
          ativo: true,
          publicado_em: "2026-08-11T09:00:00Z",
          notificado_em: null,
        },
        {
          id: "notice-b",
          origem: "celula",
          escopo: "celula",
          celula_id: "cell-b",
          titulo: "Aviso da célula B",
          conteudo: "Responsabilidade do líder.",
          ativo: true,
          publicado_em: "2026-08-11T08:00:00Z",
          notificado_em: null,
        },
      ],
      page: 1,
      page_size: 50,
      total: 3,
    });

    await renderScreen();

    expect(container.textContent).toContain("Célula B: Cuidado que transforma");
    expect(container.textContent).toContain("Aviso da igreja");
    expect(container.textContent).toContain("Aviso da célula B");
    expect(container.textContent).not.toContain("Reunião da célula A");
    expect(container.textContent).not.toContain("Aviso da célula A");
    expect(apiMock.getLedCellsTodayContext).toHaveBeenCalledWith("tok-1");
    expect(apiMock.getNextMeeting).not.toHaveBeenCalled();
    expect(apiMock.getMyNotices).not.toHaveBeenCalled();
  });

  it("não cai no vínculo de membro quando o líder ainda não tem célula liderada", async () => {
    authState.roles = ["lider_celula"];
    apiMock.getLedCellsTodayContext.mockResolvedValue({ cells: [], meeting: null });

    await renderScreen();

    expect(container.textContent).toContain("Nenhuma próxima reunião planejada.");
    expect(apiMock.getLedCellsTodayContext).toHaveBeenCalledWith("tok-1");
    expect(apiMock.getNextMeeting).not.toHaveBeenCalled();
    expect(apiMock.getMyNotices).not.toHaveBeenCalled();
  });

  it("agrupa somente ações exibidas por ID, preservando a prioridade global", async () => {
    const ids = ["u1", null, "u1", "u2", "unknown-id"];
    apiMock.fetchWorkQueuePage.mockResolvedValue({
      items: ids.map((responsavelId, index) => ({
        ...workItem, id: `group-${index}`, titulo: `Teste ${index}`,
        responsavelId, prioridade: index + 1,
      })),
      page: 1, pageSize: 25, total: ids.length,
    });
    apiMock.fetchTeamLookup.mockResolvedValue({
      items: ["u1", "u2"].map((usuarioId) => ({
        usuarioId, nome: "Nome igual", papeis: ["pastor"], tiposFila: ["visitante"],
      })),
      page: 1, pageSize: 100, total: 2,
    });
    await renderScreen();
    const groups = () => [...container.querySelectorAll("#dashboard-work-queue [role=list]")];
    const titles = () => groups().map((group) => [...group.querySelectorAll(".dh-item-title")].map((title) => title.textContent));
    expect(titles()).toEqual([["Teste 0", "Teste 2"], ["Teste 1"]]);
    expect(groups().map((group) => group.getAttribute("aria-label"))).toEqual(["Nome igual", "Não atribuído"]);
    expect(container.querySelectorAll("#dashboard-work-queue .ds-btn--primary")).toHaveLength(1);
    act(() => buttonWithText("Ver todas as 5 ações")?.click());
    expect(titles()).toEqual([["Teste 0", "Teste 2"], ["Teste 1"], ["Teste 3"], ["Teste 4"]]);
    expect(groups().map((group) => group.getAttribute("aria-label"))).toEqual(["Nome igual", "Não atribuído", "Nome igual", "Responsável não identificado"]);
    expect(container.textContent).not.toContain("unknown-id");
    act(() => buttonWithText("Meus")?.click());
    expect(titles()).toEqual([["Teste 0", "Teste 2"]]);
  });

  it("realoca a ação assumida sem perder o foco da fila", async () => {
    apiMock.queueAction.mockResolvedValue({ status: "assumido", responsavelId: "u1" });
    await renderScreen();
    const assume = container.querySelector<HTMLButtonElement>('[data-q="q1"] button[aria-label^="Assumir:"]')!;
    act(() => {
      assume.closest("details")!.open = true;
      assume.focus();
      assume.click();
    });
    await flush();
    expect(container.querySelectorAll('[data-q="q1"]')).toHaveLength(1);
    expect(container.querySelector('[data-q="q1"]')?.closest('[role="list"]')?.getAttribute("aria-label")).toBe("Responsável não identificado");
    expect(document.activeElement).toBe(container.querySelector("#dashboard-queue-title"));
  });

  describe("foco em conflito que realoca a fila", () => {
    function expectRelocatedConflict() {
      const rows = container.querySelectorAll('[data-q="q1"]');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.closest('[role="list"]')?.getAttribute("aria-label")).toBe("Responsável não identificado");
      expect(rows[0]?.querySelector('[role="alert"]')?.textContent).toContain("Já tratado por outro usuário");
    }

    function openAction(label: string) {
      const button = container.querySelector<HTMLButtonElement>(`[data-q="q1"] button[aria-label^="${label}:"]`)!;
      act(() => {
        button.closest("details")!.open = true;
        button.focus();
        button.click();
      });
      return button;
    }

    it.each(["linha", "botão desabilitado", "outra linha", "filtro"])("mantém foco adequado no conflito de assumir: %s", async (target) => {
      const pending = deferred<never>();
      apiMock.fetchWorkQueuePage.mockResolvedValue({
        items: [workItem, { ...workItem, id: "q2", titulo: "Outra ação" }],
        page: 1, pageSize: 25, total: 2,
      });
      apiMock.queueAction.mockReturnValue(pending.promise);
      await renderScreen();
      const opener = openAction("Assumir");
      const other = target === "outra linha"
        ? container.querySelector<HTMLElement>('[data-q="q2"] summary')
        : buttonWithText("Todos");
      if (target === "botão desabilitado") act(() => {
        expect(opener.disabled).toBe(true);
        document.body.tabIndex = -1;
        document.body.focus();
        document.body.removeAttribute("tabindex");
        expect(document.activeElement).toBe(document.body);
      });
      else if (target !== "linha") act(() => other!.focus());
      pending.reject(new StaleItemError("Conflito", "assumido", "u2"));
      await flush();
      expectRelocatedConflict();
      expect(opener.isConnected).toBe(false);
      expect(document.activeElement).toBe(target === "linha" || target === "botão desabilitado"
        ? container.querySelector("#dashboard-queue-title")
        : other);
    });

    it.each([true, false])("preserva modal e restaura foco ao fechar (realocação: %s)", async (moves) => {
      const pending = deferred<never>();
      apiMock.fetchTeamLookup.mockResolvedValue({
        items: [{ usuarioId: "u3", nome: "Pessoa Destino", papeis: ["pastor"], tiposFila: ["visitante"] }],
        page: 1, pageSize: 100, total: 1,
      });
      apiMock.queueAction.mockReturnValue(pending.promise);
      await renderScreen();
      const opener = openAction("Atribuir responsável");
      const dialog = container.querySelector('[role="dialog"]')!;
      const choice = dialog.querySelector<HTMLButtonElement>(".dh-picker-row")!;
      act(() => choice.click());
      const close = dialog.querySelector<HTMLButtonElement>(".ds-dialog-close")!;
      act(() => close.focus());
      pending.reject(new StaleItemError("Conflito", "assumido", moves ? "u2" : null));
      await flush();
      expect(container.querySelector('[role="dialog"]')).toBe(dialog);
      expect(document.activeElement).toBe(close);
      expect(opener.isConnected).toBe(!moves);
      if (moves) expectRelocatedConflict();
      else expect(container.querySelector('[data-q="q1"] [role="alert"]')?.textContent).toContain("Já tratado por outro usuário");
      act(() => close.click());
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(moves
        ? container.querySelector("#dashboard-queue-title")
        : opener);
    });
  });

  it("mantém três ações na primeira visão e permite expandir a fila", async () => {
    apiMock.fetchWorkQueuePage.mockResolvedValue({
      items: Array.from({ length: 5 }, (_, index) => ({
        ...workItem,
        id: `q${index + 1}`,
        titulo: `Ação ${index + 1}`,
      })),
      page: 1,
      pageSize: 25,
      total: 5,
    });

    await renderScreen();

    expect(container.querySelectorAll(".dh-item")).toHaveLength(3);
    const expand = buttonWithText("Ver todas as 5 ações");
    expect(expand).toBeDefined();

    act(() => expand?.click());

    expect(container.querySelectorAll(".dh-item")).toHaveLength(5);
    expect(buttonWithText("Mostrar menos")).toBeDefined();
  });

  it("libera a primeira página e preserva a expansão durante a hidratação", async () => {
    const firstItems = Array.from({ length: 5 }, (_, index) => ({
      ...workItem,
      id: `first-${index + 1}`,
      titulo: `Primeira ${index + 1}`,
    }));
    const restItems = Array.from({ length: 3 }, (_, index) => ({
      ...workItem,
      id: `rest-${index + 1}`,
      titulo: `Restante ${index + 1}`,
    }));
    const remainder = deferred<{ items: WorkItem[]; total: number }>();
    apiMock.fetchWorkQueuePage.mockResolvedValue({
      items: firstItems,
      page: 1,
      pageSize: 25,
      total: 8,
    });
    apiMock.fetchRemainingWorkQueuePages.mockReturnValue(remainder.promise);

    await renderScreen();

    expect(buttonWithText("Assumir")).toBeDefined();
    expect(container.querySelectorAll(".dh-item")).toHaveLength(3);
    expect(container.textContent).toContain("5 de 8 ações carregadas");
    expect(container.textContent).toContain("Cuidados que precisam de você: 8 pendências");
    const expand = buttonWithText("Ver 5 ações já carregadas");
    expect(expand).toBeDefined();

    act(() => expand?.click());
    expect(container.querySelectorAll(".dh-item")).toHaveLength(5);

    remainder.resolve({ items: restItems, total: 8 });
    await flush();

    expect(container.querySelectorAll(".dh-item")).toHaveLength(8);
    expect(buttonWithText("Mostrar menos")).toBeDefined();
    expect(container.textContent).not.toContain("Completando a fila");
  });

  it("não mostra vazio falso no filtro Meus enquanto faltam páginas", async () => {
    const remainder = deferred<{ items: WorkItem[]; total: number }>();
    apiMock.fetchWorkQueuePage.mockResolvedValue({
      items: [{ ...workItem, id: "other", responsavelId: "u2" }],
      page: 1,
      pageSize: 25,
      total: 2,
    });
    apiMock.fetchRemainingWorkQueuePages.mockReturnValue(remainder.promise);

    await renderScreen();
    act(() => buttonWithText("Meus")?.click());

    expect(container.textContent).toContain("Conferindo suas ações.");
    expect(container.textContent).not.toContain("Fila zerada.");

    remainder.resolve({
      items: [
        {
          ...workItem,
          id: "mine",
          titulo: "Minha ação encontrada depois",
          responsavelId: "u1",
        },
      ],
      total: 2,
    });
    await flush();

    expect(container.textContent).toContain("Minha ação encontrada depois");
    expect(container.textContent).not.toContain("Conferindo suas ações.");
  });

  it("mantém a primeira página e informa total parcial se a hidratação falhar", async () => {
    const firstItems = Array.from({ length: 5 }, (_, index) => ({
      ...workItem,
      id: `partial-${index + 1}`,
      titulo: `Parcial ${index + 1}`,
    }));
    apiMock.fetchWorkQueuePage.mockResolvedValue({
      items: firstItems,
      page: 1,
      pageSize: 25,
      total: 8,
    });
    apiMock.fetchRemainingWorkQueuePages.mockRejectedValue(
      new Error("página 2 offline"),
    );

    await renderScreen();

    expect(container.querySelectorAll(".dh-item")).toHaveLength(3);
    expect(container.textContent).toContain("5 de 8 ações estão disponíveis");
    expect(container.textContent).toContain("Parcial 1");
    expect(buttonWithText("Ver 5 ações já carregadas")).toBeDefined();
    expect(buttonWithText("Ver todas as 8 ações")).toBeUndefined();
    expect(container.textContent).not.toContain("Fila zerada.");
  });

  it("oculta imediatamente dados amplos após rebaixamento para membro", async () => {
    const remainder = deferred<{ items: WorkItem[]; total: number }>();
    apiMock.fetchWorkQueuePage.mockResolvedValue({
      items: [workItem],
      page: 1,
      pageSize: 25,
      total: 2,
    });
    apiMock.fetchRemainingWorkQueuePages.mockReturnValue(remainder.promise);

    await renderScreen();
    expect(container.textContent).toContain(workItem.titulo);

    authState.roles = ["membro"];
    await renderScreen();

    remainder.resolve({
      items: [{ ...workItem, id: "stale", titulo: "Ação obsoleta" }],
      total: 2,
    });
    await flush();

    expect(container.textContent).not.toContain(workItem.titulo);
    expect(container.textContent).not.toContain("Ação obsoleta");
    expect(container.textContent).toContain("Para você");
    expect(apiMock.fetchWorkQueuePage).toHaveBeenCalledTimes(1);
  });

  it("mantém a fila quando somente a visão geral falha", async () => {
    authState.roles = ["lider_celula"];
    apiMock.fetchOverview.mockRejectedValueOnce(new Error("overview offline"));

    await renderScreen();

    expect(container.textContent).toContain(workItem.titulo);
    expect(container.textContent).toContain(
      "A fila está atualizada. Dados complementares indisponíveis agora: visão geral.",
    );
  });

  it("preserva a fila e remove somente atribuição quando o lookup falha", async () => {
    apiMock.fetchTeamLookup.mockRejectedValueOnce(new Error("equipe offline"));
    apiMock.fetchWorkQueuePage.mockResolvedValue({
      items: [workItem, { ...workItem, id: "assigned", responsavelId: "u2" }],
      page: 1, pageSize: 25, total: 2,
    });

    await renderScreen();

    expect(container.textContent).toContain(workItem.titulo);
    expect(buttonWithText("Assumir")).toBeDefined();
    expect(buttonWithText("Atribuir")).toBeUndefined();
    expect(container.textContent).toContain("indisponíveis agora: equipe");
    expect(container.querySelector('[data-q="assigned"]')?.closest('[role="list"]')?.getAttribute("aria-label")).toBe("Responsável não identificado");
    expect(container.querySelector('[data-q="q1"]')?.closest('[role="list"]')?.getAttribute("aria-label")).toBe("Não atribuído");
  });

  it("preserva a fila e remove somente vínculo quando a lista de células falha", async () => {
    apiMock.fetchCells.mockRejectedValueOnce(new Error("células offline"));

    await renderScreen();

    expect(container.textContent).toContain(workItem.titulo);
    expect(buttonWithText("Assumir")).toBeDefined();
    expect(buttonWithText("Conectar à célula")).toBeUndefined();
    expect(container.textContent).toContain("indisponíveis agora: células");
  });

  it("explica falha inicial da fila sem mostrar um vazio falso", async () => {
    apiMock.fetchWorkQueuePage.mockRejectedValueOnce(new Error("offline"));

    await renderScreen();

    expect(container.textContent).toContain("Não foi possível carregar a fila de trabalho.");
    expect(container.textContent).toContain("A fila não pôde ser carregada.");
    expect(container.textContent).not.toContain("Fila zerada.");
  });

  it("preserva o evento quando outro bloco contextual falha", async () => {
    authState.roles = ["membro"];
    apiMock.fetchEvents.mockResolvedValue({
      items: [
        {
          id: "e2",
          titulo: "Culto de ensino",
          data: "2999-08-14",
          hora: "20:00",
          descricao: null,
          googleEventId: null,
          sincronizado: false,
          status: "confirmado",
        },
      ],
      page: 1,
      pageSize: 200,
      total: 1,
    });
    apiMock.getNextMeeting.mockRejectedValueOnce(new Error("célula offline"));

    await renderScreen();

    expect(container.textContent).toContain("Culto de ensino");
    expect(container.textContent).toContain("Reunião indisponível agora");
    expect(container.textContent).not.toContain("Nenhuma próxima reunião planejada");
    expect(container.textContent).toContain(
      "Algumas informações de hoje não puderam ser atualizadas.",
    );
  });

  it("não mostra vazio falso de avisos quando falha o escopo das células lideradas", async () => {
    authState.roles = ["lider_celula"];
    apiMock.getLedCellsTodayContext.mockRejectedValueOnce(
      new Error("contexto da liderança offline"),
    );
    apiMock.listNotices.mockResolvedValue({
      items: [
        {
          id: "notice-cell",
          origem: "manual",
          escopo: "celula",
          titulo: "Aviso da célula",
          conteudo: "Cuidado local",
          publicado_em: "2026-08-11T12:00:00Z",
          celula_id: "c1",
        },
      ],
      page: 1,
      page_size: 50,
      total: 1,
    });

    await renderScreen();

    expect(container.textContent).toContain("Avisos indisponíveis agora");
    expect(container.textContent).not.toContain("Nenhum aviso novo");
    expect(container.textContent).not.toContain("Aviso da célula");
  });

  it("distingue indisponibilidade total do contexto", async () => {
    authState.roles = ["membro"];
    apiMock.fetchEvents.mockRejectedValueOnce(new Error("agenda offline"));
    apiMock.getNextMeeting.mockRejectedValueOnce(new Error("célula offline"));
    apiMock.getMyNotices.mockRejectedValueOnce(new Error("avisos offline"));

    await renderScreen();

    expect(container.textContent).toContain(
      "Não foi possível carregar agenda, reunião e avisos.",
    );
    expect(container.textContent).toContain("Agenda indisponível agora");
    expect(container.textContent).toContain("Reunião indisponível agora");
    expect(container.textContent).toContain("Avisos indisponíveis agora");
    expect(container.textContent).not.toContain("Nenhum evento futuro publicado");
    expect(container.textContent).not.toContain("Nenhuma próxima reunião planejada");
    expect(container.textContent).not.toContain("Nenhum aviso novo");
  });
});

it.each(["admin", "pastor", "membro", "operador"])("restringe indicador privado em Hoje para %s", async role => {
  authState.roles = [role];
  await renderScreen();
  expect(Boolean(container.querySelector('[aria-label="Memória privada"]'))).toBe(role === "admin");
  expect(apiMock.authedFetch.mock.calls.filter(call => call[1] === "/operations/private-memory").length)
    .toBe(role === "admin" ? 1 : 0);
});

it.each(["admin", "pastor"])("compõe Central em Hoje para %s", async (role) => {
  authState.roles = [role];
  await renderScreen();
  expect(apiMock.getCentralDashboard).toHaveBeenCalledWith("tok-1", true);
  expect(apiMock.fetchWorkQueuePage).toHaveBeenCalledWith("tok-1", 1, 25, { hoje: true });
  expect(container.textContent).toContain("3 relatórios pendentes");
});
it.each(["lider_g12", "lider_consol", "lider_celula", "lider_mult", "operador", "membro"])("não consulta nem exibe contadores da Central para %s", async (role) => {
  authState.roles = [role];
  await renderScreen();
  expect(apiMock.getCentralDashboard).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Pendências da Central");
});
it("remove contadores imediatamente ao perder papel da Central", async () => {
  await renderScreen();
  expect(container.textContent).toContain("3 relatórios pendentes");
  authState.roles = ["lider_g12"];
  act(() => root.render(h(DashboardScreen)));
  expect(container.textContent).not.toContain("Pendências da Central");
  await flush();
  expect(apiMock.getCentralDashboard).toHaveBeenCalledTimes(1);
});

describe("DashboardScreen — botão Fonovisita", () => {
  // O servidor cria ou renova a pendência. Quem conclui é o consolidador, na trilha.
  const COMO_CONCLUIR = "Para concluir, o consolidador confirma a etapa em Consolidar.";

  async function tocar() {
    apiMock.fetchWorkQueuePage.mockResolvedValue({
      items: [{ ...workItem, tipo: "fonovisita", titulo: "Fonovisita de consolidação pendente", prazo: null }],
      page: 1, pageSize: 25, total: 1,
    });
    await renderScreen();
    const botao = buttonWithText("Fonovisita")!;
    // O nome lido em voz alta também não promete que a visita fica registrada.
    expect.soft(botao.getAttribute("aria-label")).toBe("Fonovisita: Fonovisita de consolidação pendente");
    act(() => botao.click());
    await flush();
    return container.querySelector(".ds-toast-region")!;
  }

  it.each([
    ["created", `Fonovisita colocada na fila. ${COMO_CONCLUIR}`],
    ["updated", `Esta fonovisita já estava na fila e continua pendente. ${COMO_CONCLUIR}`],
  ])("com a resposta %s, diz o que aconteceu e onde concluir", async (status, frase) => {
    apiMock.queueFonovisita.mockResolvedValue({ status, itemId: "q1" });
    const avisos = await tocar();
    expect(apiMock.queueFonovisita).toHaveBeenCalledWith("tok-1", "p1");
    expect(avisos.textContent).toContain(frase);
    expect(avisos.textContent).not.toContain("registrada na trilha");
  });

  it("quando já foi confirmada, repete a explicação do servidor", async () => {
    apiMock.queueFonovisita.mockRejectedValue(new ApiError(409, "Esta fonovisita já foi confirmada. Atualize a tela."));
    expect((await tocar()).textContent).toContain("Esta fonovisita já foi confirmada. Atualize a tela.");
  });
});

describe("DashboardScreen — memória privada", () => {
  const quadro = () => container.querySelector('section[aria-label="Memória privada"]');

  it("escondida: o administrador não vê o quadro nem o reset, e nada é consultado", async () => {
    escondidas.add("conteudoPrivado");
    await renderScreen();
    expect(quadro()).toBeNull();
    expect(container.textContent).not.toMatch(/memória|conteúdo privado/i);
    expect(apiMock.authedFetch.mock.calls.map(([, caminho]) => caminho)).not.toContain("/operations/private-memory");
    // O quadro vizinho continua no lugar.
    expect(container.textContent).toContain("3 relatórios pendentes");
  });

  it.each([["admin", true], ["pastor", false]] as const)("devolvida: %s vê o quadro? %s", async (papel, ve) => {
    authState.roles = [papel];
    await renderScreen();
    expect(quadro() !== null).toBe(ve);
    expect(apiMock.authedFetch.mock.calls.some(([, caminho]) => caminho === "/operations/private-memory")).toBe(ve);
  });
});
