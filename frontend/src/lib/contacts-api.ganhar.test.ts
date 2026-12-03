import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchContactsPage, fetchGanharPage, fetchPipeline, type Contact } from "./contacts-api";
import { clearAuthedResponseCache } from "./dashboard-api";

function makeContact(index: number, overrides: Partial<Contact> = {}): Contact {
  return {
    id: `cap27-person-${index}`,
    nome: `Pessoa Sintética ${index}`,
    telefone: `55000000${String(index).padStart(5, "0")}`,
    email: `pessoa${index}@example.test`,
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

afterEach(() => {
  vi.unstubAllGlobals();
  clearAuthedResponseCache();
});

describe("CAP-27 contacts-api: fetchPipeline e fetchGanharPage", () => {
  it("consulta /pipeline e /pipeline/summary em paralelo com etapa=ganhar, group, página e q limitado a 120 caracteres", async () => {
    const longSearch = `  ${"a".repeat(130)}  `;
    const expectedQ = "a".repeat(120);
    const rows = Array.from({ length: 50 }, (_, index) => makeContact(index + 1));
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/pipeline") {
        return Response.json({ items: rows, page: 2, pageSize: 50, total: 245 });
      }
      if (url.pathname === "/pipeline/summary") {
        return Response.json({
          total: 245,
          novosContatos: 140,
          visitantesSemCelula: 80,
          visitantesComDecisao: 25,
        });
      }
      throw new Error(`Rota inesperada: ${url.pathname}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchGanharPage("tok-cap27", {
      page: 2,
      pageSize: 50,
      group: "novos-contatos",
      q: longSearch,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const pipelineUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    const summaryUrl = new URL(String(fetchMock.mock.calls[1]?.[0]));
    expect(pipelineUrl.pathname).toBe("/pipeline");
    expect(pipelineUrl.searchParams.get("etapa")).toBe("ganhar");
    expect(pipelineUrl.searchParams.get("group")).toBe("novos-contatos");
    expect(pipelineUrl.searchParams.get("page")).toBe("2");
    expect(pipelineUrl.searchParams.get("pageSize")).toBe("50");
    expect(pipelineUrl.searchParams.get("q")).toBe(expectedQ);

    expect(summaryUrl.pathname).toBe("/pipeline/summary");
    expect(summaryUrl.searchParams.get("etapa")).toBe("ganhar");
    expect(summaryUrl.searchParams.get("q")).toBe(expectedQ);
    expect(summaryUrl.searchParams.has("group")).toBe(false);

    expect(result.items).toHaveLength(50);
    expect(result.total).toBe(245);
    expect(result.summary).toEqual({
      total: 245,
      novosContatos: 140,
      visitantesSemCelula: 80,
      visitantesComDecisao: 25,
    });
  });

  it("falha fechado quando /pipeline/summary retorna 403 ou 500 sem cair no fallback legado", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/pipeline") {
        return Response.json({ items: [], page: 1, pageSize: 50, total: 0 });
      }
      return Response.json({ detail: "Sem permissão" }, { status: 403 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchGanharPage("tok-denied", { page: 1, pageSize: 50, group: "visitantes" }),
    ).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("mantém fallback legado além de 200 registros apenas quando /pipeline/summary retorna 404", async () => {
    const allRows = Array.from({ length: 210 }, (_, index) =>
      makeContact(index + 1, {
        nome: index === 204 ? "Visitante Além 200" : `Contato Sintético ${index + 1}`,
        subetapa: index >= 120 ? "visitante" : "novo_contato",
        presencasCelula: index >= 120 ? 1 : 0,
        aceitouJesus: index === 204,
      }),
    );

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/pipeline/summary") {
        return Response.json({ detail: "Not Found" }, { status: 404 });
      }
      const page = Number(url.searchParams.get("page") ?? 1);
      const size = Number(url.searchParams.get("pageSize") ?? 200);
      return Response.json({
        items: allRows.slice((page - 1) * size, page * size),
        page,
        pageSize: size,
        total: allRows.length,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchGanharPage("tok-legacy", {
      page: 1,
      pageSize: 50,
      group: "visitantes",
      q: "Além 200",
    });

    expect(result.items.map((item) => item.id)).toEqual(["cap27-person-205"]);
    expect(result.total).toBe(1);
    expect(result.summary).toEqual({
      total: 1,
      novosContatos: 0,
      visitantesSemCelula: 1,
      visitantesComDecisao: 1,
    });
  });

  it("rejeita página duplicada ou total inconsistente no fallback legado 404", async () => {
    const firstBatch = Array.from({ length: 200 }, (_, index) => makeContact(index + 1));
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/pipeline/summary") {
        return Response.json({ detail: "Not Found" }, { status: 404 });
      }
      return Response.json({
        items: firstBatch,
        page: 1,
        pageSize: 200,
        total: 205,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchGanharPage("tok-dup", { page: 1, pageSize: 50, group: "novos-contatos" }),
    ).rejects.toMatchObject({ status: 502 });
  });

  it("sanitiza página e pageSize e respeita AbortSignal em fetchPipeline", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchPipeline("tok-abort", "ganhar", 999, { page: 0, signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejeita drift de total no fallback legado 404 de fetchGanharPage", async () => {
    const batch1 = Array.from({ length: 200 }, (_, index) => makeContact(index + 1));
    const batch2 = [makeContact(201)];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/pipeline/summary") {
        return Response.json({ detail: "Not Found" }, { status: 404 });
      }
      const page = Number(url.searchParams.get("page") ?? 1);
      if (page === 1) {
        return Response.json({ items: batch1, page: 1, pageSize: 200, total: 205 });
      }
      return Response.json({ items: batch2, page: 2, pageSize: 200, total: 206 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchGanharPage("tok-drift", { page: 1, pageSize: 50, group: "novos-contatos" }),
    ).rejects.toMatchObject({ status: 502 });
  });

  it("limita q a 120 caracteres em fetchContactsPage", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) =>
      Response.json({
        items: [makeContact(1)],
        page: 1,
        pageSize: 50,
        total: 1,
        searchSupported: true,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await fetchContactsPage("tok-contacts-120", {
      page: 1,
      pageSize: 50,
      view: "pending",
      q: `  ${"b".repeat(145)}  `,
    });

    const calledUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(calledUrl.searchParams.get("q")).toBe("b".repeat(120));
  });
});
