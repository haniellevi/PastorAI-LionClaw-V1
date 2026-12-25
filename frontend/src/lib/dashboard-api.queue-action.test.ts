import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, StaleItemError, queueAction, resolveQueueItem } from "./dashboard-api";

function answer(status: number, body?: unknown) {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(body === undefined ? "" : JSON.stringify(body), { status }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("a chamada deveria ter sido recusada");
    },
    (error: unknown) => error,
  );

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolveQueueItem — concluir pendência", () => {
  it("manda o que foi feito e devolve o estado gravado", async () => {
    const fetchMock = answer(200, { status: "resolvido", itemId: "q1", responsavelId: null });

    await expect(resolveQueueItem("tok", "q1", "Falei com ela por telefone.")).resolves.toEqual({
      status: "resolvido",
      itemId: "q1",
      responsavelId: null,
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/work-queue/q1/action");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      action: "resolve",
      mensagem: "Falei com ela por telefone.",
    });
  });

  it.each([
    [403, "Só quem está com a pendência, o pastor ou o administrador pode concluir. Assuma primeiro."],
    [404, "Item não encontrado"],
    [409, "Outra alteração estava em andamento. Tente de novo."],
    [422, "Escreva em poucas palavras o que foi feito."],
  ])("repete a recusa %i do servidor em português", async (status, detail) => {
    answer(status, { detail });

    const error = await failure(resolveQueueItem("tok", "q1", "Falei com ela."));

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status, message: detail });
  });

  it("explica o limite quando o servidor recusa o tamanho do texto", async () => {
    answer(422, {
      detail: [{ type: "string_too_long", loc: ["body", "mensagem"], msg: "String should have at most 500 characters" }],
    });

    const error = await failure(resolveQueueItem("tok", "q1", "x".repeat(501)));

    expect(error).toMatchObject({ status: 422, message: "Escreva em até 500 letras." });
  });

  it("no servidor que ainda não conclui, diz que nada foi gravado", async () => {
    answer(422, {
      detail: [{ type: "literal_error", loc: ["body", "action"], msg: "Input should be 'assume' or 'assign'" }],
    });

    const error = await failure(resolveQueueItem("tok", "q1", "Falei com ela."));

    expect(error).toMatchObject({
      status: 422,
      message:
        "Concluir ainda não está disponível nesta versão do servidor. Nada foi gravado: a pendência continua aberta.",
    });
  });

  it("carrega o estado real quando outra pessoa já concluiu", async () => {
    answer(409, {
      detail: {
        error: "stale_item",
        message: "Item já foi assumido ou resolvido por outro usuário",
        status: "resolvido",
        responsavelId: "u2",
      },
    });

    const error = await failure(resolveQueueItem("tok", "q1", "Falei com ela."));

    expect(error).toBeInstanceOf(StaleItemError);
    expect(error).toMatchObject({ itemStatus: "resolvido", responsavelId: "u2" });
  });
});

describe("queueAction — recusa por alteração em andamento", () => {
  it.each(["assume", "assign"] as const)(
    "em %s, pede para tentar de novo sem dizer que o item é de outra pessoa",
    async (action) => {
      answer(409, { detail: "Outra alteração estava em andamento. Tente de novo." });

      const error = await failure(queueAction("tok", "q1", action, "u2"));

      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({
        status: 409,
        message: "Outra alteração estava em andamento. Tente de novo.",
      });
    },
  );

  it("sem explicação do servidor, continua tratando como item de outra pessoa", async () => {
    answer(409);

    expect(await failure(queueAction("tok", "q1", "assume"))).toBeInstanceOf(StaleItemError);
  });
});
