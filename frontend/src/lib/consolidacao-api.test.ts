import { afterEach, describe, expect, it, vi } from "vitest";

import { SessionExpiredError } from "./api";
import {
  answerInvitation,
  assignConsolidador,
  fetchInvitations,
  inviteConsolidador,
  type ConsolidationInvitation,
} from "./consolidacao-api";
import { ApiError } from "./dashboard-api";

afterEach(() => {
  vi.unstubAllGlobals();
});

const syntheticInvitation: ConsolidationInvitation = {
  id: "convite-01",
  consolidacaoId: "consol-01",
  responsavelId: "user-dest-01",
  status: "atribuida",
  prazoAceite: "2099-10-18T18:00:00Z",
  autoatribuicao: false,
};

describe("consolidacao-api (coleção separada de convites)", () => {
  it("fetchInvitations consulta GET /consolidacao/convites sem fallback para /atribuicoes", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        items: [
          {
            id: "consol-01",
            pessoaId: "pessoa-01",
            pessoaNome: "Pessoa Sintética",
            responsavelId: null,
            convite: syntheticInvitation,
            etapasConfirmadas: ["aceitou_jesus"],
            tiposNecessarios: ["fonovisita"],
            prazoConexao: null,
          },
        ],
        nextCursor: "cursor-2",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchInvitations("tok-sintetico", "cursor-1");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/consolidacao/convites?after=cursor-1");
    expect(url).not.toContain("/consolidacao/atribuicoes");
    expect(init.cache).toBe("no-store");
    expect(result).toEqual({
      available: true,
      items: [
        expect.objectContaining({
          id: "consol-01",
          convite: syntheticInvitation,
        }),
      ],
      nextCursor: "cursor-2",
    });
  });

  it("fetchInvitations trata 404 da coleção nova como indisponibilidade explícita sem fabricar lista", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({ detail: "Not Found" }, { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchInvitations("tok-sintetico");
    expect(result).toEqual({ available: false });
  });

  it.each([403, 500, 503])(
    "fetchInvitations mantém HTTP %s como ApiError sem mascarar como indisponível",
    async (status) => {
      const fetchMock = vi.fn().mockResolvedValue(
        Response.json({ detail: `Falha sintética ${status}` }, { status }),
      );
      vi.stubGlobal("fetch", fetchMock);

      await expect(fetchInvitations("tok-sintetico")).rejects.toMatchObject({
        name: "ApiError",
        status,
      });
    },
  );

  it("fetchInvitations propaga SessionExpiredError em 401 e ApiError em falha de rede", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockRejectedValueOnce(new Error("offline"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchInvitations("tok-sintetico")).rejects.toBeInstanceOf(SessionExpiredError);
    await expect(fetchInvitations("tok-sintetico")).rejects.toBeInstanceOf(ApiError);
  });

  it("inviteConsolidador usa POST /consolidacao/{id}/convites e nunca /pipeline/assign-consolidador", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json(syntheticInvitation));
    vi.stubGlobal("fetch", fetchMock);

    const result = await inviteConsolidador("tok-sintetico", "consol-01", "user-dest-01");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/consolidacao/consol-01/convites");
    expect(url).not.toContain("/pipeline/assign-consolidador");
    expect(url).not.toContain("/atribuicoes");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ responsavelId: "user-dest-01" });
    expect(result).toEqual(syntheticInvitation);
  });

  it("inviteConsolidador mantém 404 de ação específica e 403/500 como erro", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ detail: "Consolidação não encontrada" }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ detail: "Sem permissão" }, { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(inviteConsolidador("tok-sintetico", "consol-01", "user-dest-01")).rejects.toMatchObject({
      status: 404,
      message: "Consolidação não encontrada",
    });
    await expect(inviteConsolidador("tok-sintetico", "consol-01", "user-dest-01")).rejects.toMatchObject({
      status: 403,
    });
  });

  it("inviteConsolidador explica a recusa de Líder de Célula e preserva as outras", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ detail: "Esta pessoa está fora do escopo do responsável" }, { status: 422 }),
      )
      .mockResolvedValueOnce(
        Response.json({ detail: "O cadastro de pessoa do responsável está arquivado" }, { status: 422 }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(inviteConsolidador("tok-sintetico", "consol-01", "user-dest-01")).rejects.toMatchObject({
      status: 422,
      message:
        "Convite não registrado. Líder de Célula só pode ser convidado para quem está vinculado à célula dele: um pastor ou administrador pode vincular a pessoa, ou escolha outro responsável. Se o convidado não é Líder de Célula, toque em Atualizar convites.",
    });
    await expect(inviteConsolidador("tok-sintetico", "consol-01", "user-dest-01")).rejects.toMatchObject({
      status: 422,
      message: "O cadastro de pessoa do responsável está arquivado",
    });
  });

  it("answerInvitation usa POST /consolidacao/{id}/convites/{conviteId}/resposta e aceita estado obsoleta", async () => {
    const obsolete: ConsolidationInvitation = {
      ...syntheticInvitation,
      status: "obsoleta",
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json(obsolete))
      .mockResolvedValueOnce(Response.json({ detail: "Convite não encontrado" }, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await answerInvitation("tok-sintetico", syntheticInvitation, true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/consolidacao/consol-01/convites/convite-01/resposta");
    expect(url).not.toContain("/atribuicoes/");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ aceitar: true });
    expect(result.status).toBe("obsoleta");

    await expect(answerInvitation("tok-sintetico", syntheticInvitation, true)).rejects.toMatchObject({
      status: 404,
      message: "Convite não encontrado",
    });
  });

  it("assignConsolidador legado permanece preservado para consumidores externos", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        status: "assigned",
        consolidacaoId: "consol-01",
        responsavelId: "user-01",
        atribuicaoId: null,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await assignConsolidador("tok-sintetico", "consol-01", "user-01");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/pipeline/assign-consolidador");
    expect(init.method).toBe("POST");
    expect(result.status).toBe("assigned");
  });
});
