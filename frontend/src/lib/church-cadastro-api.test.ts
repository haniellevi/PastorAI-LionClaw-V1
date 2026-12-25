import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { fetchChurchCadastroCapability, getChurchCadastro, saveChurchCadastro } from "./church-cadastro-api";
import { SessionExpiredError } from "./api";
import { ApiError } from "./dashboard-api";

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => { fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock); });
afterEach(() => vi.unstubAllGlobals());

it("version:1 diz que a rota nova existe, 404 diz que não existe, e nada usa cache", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ version: 1 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect(await fetchChurchCadastroCapability("token-a")).toBe(true);
  expect(await fetchChurchCadastroCapability("token-a")).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  for (const [url, init] of fetchMock.mock.calls) {
    expect(url).toContain("/igreja/cadastro/capabilities");
    expect(init.cache).toBe("no-store");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer token-a");
  }
});

it("rede, servidor com erro e versão desconhecida viram erro, nunca \"rota não existe\"", async () => {
  fetchMock.mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ version: 2 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(fetchChurchCadastroCapability("token-a")).rejects.toBeInstanceOf(ApiError);
  await expect(fetchChurchCadastroCapability("token-a")).rejects.toMatchObject({ status: 503 });
  await expect(fetchChurchCadastroCapability("token-a")).rejects.toBeInstanceOf(ApiError);
  await expect(fetchChurchCadastroCapability("token-a")).rejects.toBeInstanceOf(SessionExpiredError);
});

it("GET e PUT usam apenas o cadastro institucional da sessão", async () => {
  const data = { enderecoInstitucional: "Rua Exemplo, 100", horariosCulto: "Domingo, 19h" };
  fetchMock.mockResolvedValueOnce(Response.json(data)).mockResolvedValueOnce(Response.json(data));
  expect(await getChurchCadastro("token-a")).toEqual(data);
  expect(await saveChurchCadastro("token-a", data)).toEqual(data);
  const [getUrl, getInit] = fetchMock.mock.calls[0] as [string, RequestInit];
  const [putUrl, putInit] = fetchMock.mock.calls[1] as [string, RequestInit];
  expect(getUrl).toContain("/igreja/cadastro");
  expect(getInit.cache).toBe("no-store");
  expect(putUrl).toBe(getUrl);
  expect(putInit.method).toBe("PUT");
  expect(JSON.parse(putInit.body as string)).toEqual(data);
});
