// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Contact, GanharSummary } from "@/lib/contacts-api";

const authState = vi.hoisted(() => ({
  roles: ["pastor"] as string[],
  churchId: "igreja-sintetica-cap27",
  expireSession: vi.fn(),
}));

const apiMock = vi.hoisted(() => ({
  fetchGanharPage: vi.fn(),
  promoteContact: vi.fn(),
  linkContactCell: vi.fn(),
  clearAuthedResponseCache: vi.fn(),
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    token: "tok-cap27",
    user: { roles: authState.roles, churchId: authState.churchId },
    expireSession: authState.expireSession,
  }),
}));

vi.mock("@/lib/contacts-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/contacts-api")>();
  return {
    ...actual,
    fetchGanharPage: apiMock.fetchGanharPage,
    promoteContact: apiMock.promoteContact,
    linkContactCell: apiMock.linkContactCell,
  };
});

vi.mock("@/lib/dashboard-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dashboard-api")>();
  return {
    ...actual,
    clearAuthedResponseCache: apiMock.clearAuthedResponseCache,
  };
});

const { ApiError } = await import("@/lib/dashboard-api");
const { GanharScreen } = await import("./GanharScreen");

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function makeContact(index: number, overrides: Partial<Contact> = {}): Contact {
  return {
    id: `ganhar-p-${index}`,
    nome: `Contato Ganhar ${index}`,
    telefone: `55000000${String(index).padStart(5, "0")}`,
    email: `contato${index}@example.test`,
    genero: null,
    tipo: "contato",
    etapa: "ganhar",
    subetapa: "novo_contato",
    acompanhamento: null,
    semInteresse: false,
    semInteresseMotivo: null,
    presencasCelula: 0,
    aceitouJesus: false,
    celulaId: null,
    liderId: null,
    aptoLider: false,
    liderDeCelula: false,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

function buttonWithText(text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === text,
  );
}

function typeInSearch(value: string) {
  const input = container.querySelector<HTMLInputElement>("#ganhar-search")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  vi.useFakeTimers();
  authState.roles = ["pastor"];
  authState.churchId = "igreja-sintetica-cap27";
  authState.expireSession.mockClear();
  apiMock.fetchGanharPage.mockReset();
  apiMock.promoteContact.mockReset();
  apiMock.linkContactCell.mockReset();
  apiMock.clearAuthedResponseCache.mockReset();

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("GanharScreen — CAP-27 busca no servidor, grupo, paginação >200 e summary", () => {
  it("exibe contadores globais >200 nas abas e resumo, alerta de visitantes e paginação estável", async () => {
    const page1Items = Array.from({ length: 50 }, (_, i) => makeContact(i + 1));
    const page2Items = Array.from({ length: 50 }, (_, i) => makeContact(i + 51));
    const summary: GanharSummary = {
      total: 235,
      novosContatos: 130,
      visitantesSemCelula: 64,
      visitantesComDecisao: 18,
    };

    apiMock.fetchGanharPage
      .mockResolvedValueOnce({
        items: page1Items,
        page: 1,
        pageSize: 50,
        total: 130,
        summary,
      })
      .mockResolvedValueOnce({
        items: page2Items,
        page: 2,
        pageSize: 50,
        total: 130,
        summary,
      });

    await act(async () => {
      root.render(h(GanharScreen));
    });
    await flush();

    expect(apiMock.fetchGanharPage).toHaveBeenCalledWith(
      "tok-cap27",
      expect.objectContaining({
        page: 1,
        pageSize: 50,
        group: "novos-contatos",
        signal: expect.any(AbortSignal),
      }),
    );

    const tabsText = container.querySelector(".people-filter-group")?.textContent?.replace(/\s+/g, " ");
    expect(tabsText).toContain("Novos contatos 130");
    expect(tabsText).toContain("Visitantes 105");

    const stats = [...container.querySelectorAll(".stat")];
    expect(stats.map((el) => el.querySelector(".val")?.textContent)).toEqual(["130", "64", "18", "235"]);
    // Visitantes sem acompanhamento deve marcar alerta usando summary global mesmo na aba novos-contatos.
    expect(stats[1]?.classList.contains("alert")).toBe(true);

    const nav = container.querySelector('nav[aria-label="Paginação da base de entrada"]');
    expect(nav).not.toBeNull();
    expect(nav?.textContent).toContain("Mostrando 1–50 de 130");
    expect(nav?.textContent).toContain("Página 1 de 3");

    await act(async () => {
      buttonWithText("Próxima página")?.click();
    });
    await flush();

    expect(apiMock.fetchGanharPage).toHaveBeenLastCalledWith(
      "tok-cap27",
      expect.objectContaining({ page: 2, pageSize: 50, group: "novos-contatos" }),
    );
    expect(container.textContent).toContain("Contato Ganhar 51");
    const navPage2 = container.querySelector('nav[aria-label="Paginação da base de entrada"]');
    expect(navPage2?.textContent).toContain("Mostrando 51–100 de 130");
    expect(navPage2?.textContent).toContain("Página 2 de 3");
  });

  it("aplica busca q no servidor com debounce, reseta página para 1 e limpa imediatamente", async () => {
    apiMock.fetchGanharPage
      .mockResolvedValueOnce({
        items: [makeContact(1)],
        page: 1,
        pageSize: 50,
        total: 120,
        summary: { total: 220, novosContatos: 120, visitantesSemCelula: 50, visitantesComDecisao: 10 },
      })
      .mockResolvedValueOnce({
        items: [makeContact(51)],
        page: 2,
        pageSize: 50,
        total: 120,
        summary: { total: 220, novosContatos: 120, visitantesSemCelula: 50, visitantesComDecisao: 10 },
      })
      .mockResolvedValueOnce({
        items: [],
        page: 1,
        pageSize: 50,
        total: 0,
        summary: { total: 0, novosContatos: 0, visitantesSemCelula: 0, visitantesComDecisao: 0 },
      })
      .mockResolvedValueOnce({
        items: [makeContact(1)],
        page: 1,
        pageSize: 50,
        total: 120,
        summary: { total: 220, novosContatos: 120, visitantesSemCelula: 50, visitantesComDecisao: 10 },
      });

    await act(async () => {
      root.render(h(GanharScreen));
    });
    await flush();

    await act(async () => {
      buttonWithText("Próxima página")?.click();
    });
    await flush();
    expect(apiMock.fetchGanharPage).toHaveBeenLastCalledWith(
      "tok-cap27",
      expect.objectContaining({ page: 2 }),
    );

    await act(async () => {
      typeInSearch("Inexistente");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(251);
    });
    await flush();

    expect(apiMock.fetchGanharPage).toHaveBeenLastCalledWith(
      "tok-cap27",
      expect.objectContaining({ page: 1, group: "novos-contatos", q: "Inexistente" }),
    );
    expect(container.textContent).toContain("Nenhuma pessoa encontrada para esta busca.");

    const clearBtn = buttonWithText("Limpar busca");
    expect(clearBtn).toBeDefined();
    await act(async () => {
      clearBtn?.click();
    });
    await flush();

    expect(container.querySelector<HTMLInputElement>("#ganhar-search")?.value).toBe("");
    expect(apiMock.fetchGanharPage).toHaveBeenLastCalledWith(
      "tok-cap27",
      expect.objectContaining({ page: 1, group: "novos-contatos" }),
    );
    expect(apiMock.fetchGanharPage.mock.calls.at(-1)?.[1]?.q).toBeUndefined();
  });

  it("cancela leituras obsoletas na troca rápida de busca e aba sem exibir erro", async () => {
    apiMock.fetchGanharPage
      .mockResolvedValueOnce({
        items: [makeContact(1)],
        page: 1,
        pageSize: 50,
        total: 1,
        summary: { total: 1, novosContatos: 1, visitantesSemCelula: 0, visitantesComDecisao: 0 },
      })
      .mockImplementation(
        (_token: string, params: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            params.signal.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          }),
      );

    await act(async () => {
      root.render(h(GanharScreen));
    });
    await flush();

    await act(async () => {
      typeInSearch("Ana");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(251);
    });
    const firstSearchSignal = apiMock.fetchGanharPage.mock.calls[1]?.[1]?.signal as AbortSignal;
    expect(firstSearchSignal.aborted).toBe(false);

    // Troca de aba aborta a busca pendente sem exibir erro de rede.
    const visTab = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.startsWith("Visitantes"),
    );
    await act(async () => {
      visTab?.click();
    });
    await flush();

    expect(firstSearchSignal.aborted).toBe(true);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("invalida /pipeline/summary? ao clicar em Atualizar", async () => {
    apiMock.fetchGanharPage.mockResolvedValue({
      items: [makeContact(1)],
      page: 1,
      pageSize: 50,
      total: 1,
      summary: { total: 1, novosContatos: 1, visitantesSemCelula: 0, visitantesComDecisao: 0 },
    });

    await act(async () => {
      root.render(h(GanharScreen));
    });
    await flush();

    await act(async () => {
      buttonWithText("Atualizar")?.click();
    });
    await flush();

    const clearedPrefixes = apiMock.clearAuthedResponseCache.mock.calls.flatMap(
      (call) => call[1] as string[],
    );
    expect(clearedPrefixes).toContain("/pipeline/summary?");
    expect(clearedPrefixes).toContain("/pipeline?");
  });

  it("volta à página anterior quando a promoção remove o último item da página > 1", async () => {
    const lastVisitor = makeContact(51, {
      tipo: "visitante",
      subetapa: "visitante",
      presencasCelula: 3,
    });
    const page1Visitors = Array.from({ length: 50 }, (_, i) =>
      makeContact(i + 1, { tipo: "visitante", subetapa: "visitante", presencasCelula: 2 }),
    );
    const summaryBefore: GanharSummary = {
      total: 51,
      novosContatos: 0,
      visitantesSemCelula: 51,
      visitantesComDecisao: 0,
    };
    const summaryAfter: GanharSummary = {
      total: 50,
      novosContatos: 0,
      visitantesSemCelula: 50,
      visitantesComDecisao: 0,
    };

    apiMock.fetchGanharPage
      .mockResolvedValueOnce({ items: [], page: 1, pageSize: 50, total: 0, summary: summaryBefore })
      .mockResolvedValueOnce({ items: page1Visitors, page: 1, pageSize: 50, total: 51, summary: summaryBefore })
      .mockResolvedValueOnce({ items: [lastVisitor], page: 2, pageSize: 50, total: 51, summary: summaryBefore })
      .mockResolvedValueOnce({ items: page1Visitors, page: 1, pageSize: 50, total: 50, summary: summaryAfter });
    apiMock.promoteContact.mockResolvedValueOnce({ status: "ok" });

    await act(async () => {
      root.render(h(GanharScreen));
    });
    await flush();

    const visTab = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.startsWith("Visitantes"),
    );
    await act(async () => {
      visTab?.click();
    });
    await flush();

    await act(async () => {
      buttonWithText("Próxima página")?.click();
    });
    await flush();
    expect(container.textContent).toContain("Contato Ganhar 51");

    await act(async () => {
      buttonWithText("Avançar para Consolidar")?.click();
    });
    await flush();

    expect(apiMock.fetchGanharPage).toHaveBeenLastCalledWith(
      "tok-cap27",
      expect.objectContaining({ page: 1, group: "visitantes" }),
    );
    expect(container.textContent).toContain("Contato Ganhar 1");
  });

  it("esconde tabela e contadores antigos se a troca de aba falhar", async () => {
    apiMock.fetchGanharPage
      .mockResolvedValueOnce({
        items: [makeContact(1)],
        page: 1,
        pageSize: 50,
        total: 1,
        summary: { total: 2, novosContatos: 1, visitantesSemCelula: 1, visitantesComDecisao: 0 },
      })
      .mockRejectedValueOnce(new ApiError(500, "Falha ao carregar visitantes."));

    await act(async () => {
      root.render(h(GanharScreen));
    });
    await flush();

    const visTab = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.startsWith("Visitantes"),
    );
    await act(async () => {
      visTab?.click();
    });
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Falha ao carregar visitantes.",
    );
    expect(container.textContent).not.toContain("Contato Ganhar 1");
    expect(container.querySelector(".people-filter-group .num")).toBeNull();
    expect(container.querySelector('nav[aria-label="Paginação da base de entrada"]')).toBeNull();
  });

  it("isola dados entre igrejas/identidades distintas sem vazar lista anterior", async () => {
    apiMock.fetchGanharPage
      .mockResolvedValueOnce({
        items: [makeContact(1, { nome: "Contato Igreja A" })],
        page: 1,
        pageSize: 50,
        total: 1,
        summary: { total: 1, novosContatos: 1, visitantesSemCelula: 0, visitantesComDecisao: 0 },
      })
      .mockImplementationOnce(() => new Promise(() => {}));

    await act(async () => {
      root.render(h(GanharScreen));
    });
    await flush();
    expect(container.textContent).toContain("Contato Igreja A");

    authState.churchId = "igreja-sintetica-b";
    await act(async () => {
      root.render(h(GanharScreen));
    });

    expect(container.textContent).not.toContain("Contato Igreja A");
    expect(container.querySelector(".people-filter-group .num")).toBeNull();
  });
});
