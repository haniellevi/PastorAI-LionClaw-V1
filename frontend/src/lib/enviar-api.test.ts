import { afterEach, describe, expect, it, vi } from "vitest";

import { SessionExpiredError } from "./api";
import { ApiError } from "./dashboard-api";
import { getAvaliacao, getEnviarHistorico, getEnviarPessoas, postAvaliacao } from "./enviar-api";

afterEach(() => {
  vi.unstubAllGlobals();
});

const query = { q: "", page: 1 };

describe("enviar-api (coleções do Enviar)", () => {
  it.each([
    ["pessoas", () => getEnviarPessoas("tok-sintetico", { ...query, grupo: "pendentes" })],
    ["historico", () => getEnviarHistorico("tok-sintetico", query)],
  ] as const)("404 na coleção %s vira indisponível explícito, sem lista", async (colecao, call) => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ detail: "Not Found" }, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(call()).resolves.toEqual({ available: false });
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain(`/enviar/${colecao}?`);
  });

  it("200 legítimo, inclusive vazio, continua como página disponível", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ items: [], total: 0, page: 1, page_size: 25 })));
    await expect(getEnviarPessoas("tok-sintetico", query)).resolves.toEqual({ available: true, items: [], total: 0, page: 1, page_size: 25 });
  });

  it("401 expira a sessão", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ detail: "Sessão expirada" }, { status: 401 })));
    await expect(getEnviarPessoas("tok-sintetico", query)).rejects.toBeInstanceOf(SessionExpiredError);
  });

  it.each([403, 500, 503])("%s continua erro real com detail", async status => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ detail: `Falha sintética ${status}` }, { status })));
    const error = await getEnviarHistorico("tok-sintetico", query).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status, message: `Falha sintética ${status}` });
  });

  it("falha de rede continua erro", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(getEnviarPessoas("tok-sintetico", query)).rejects.toBeInstanceOf(Error);
  });

  it("404 no detalhe e na ação de avaliação continua erro, nunca indisponível", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ detail: "Not Found" }, { status: 404 })));
    await expect(getAvaliacao("tok-sintetico", "pessoa-sintetica")).rejects.toMatchObject({ status: 404 });
    await expect(postAvaliacao("tok-sintetico", "pessoa-sintetica", { id: "a", decisao: "nao_apto", origem: "avaliacao", motivo: "m" }))
      .rejects.toMatchObject({ status: 404 });
  });
});
