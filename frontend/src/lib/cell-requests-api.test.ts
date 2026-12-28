import { afterEach, describe, expect, it, vi } from "vitest";

import { approveRequest, rejectRequest, resubmitRequest } from "./cell-requests-api";

afterEach(() => vi.unstubAllGlobals());

function recusa(status: number, detail: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ detail }), { status, headers: { "content-type": "application/json" } })),
  );
}

describe("recusas dos pedidos de célula, em palavras", () => {
  it.each([
    ["celula_destino_id: a célula de destino está inativa", "A célula de destino está inativa"],
    ["anfitriao_id: pessoa não encontrada nesta igreja", "Pessoa não encontrada nesta igreja"],
    ["liderId: pessoa já lidera uma célula ativa", "Pessoa já lidera uma célula ativa"],
    ["Quem originou a solicitação não pode decidi-la (segregação 3.1)", "Quem originou a solicitação não pode decidi-la"],
    ["Solicitação não está aguardando aprovação", "Solicitação não está aguardando aprovação"],
    ["Paula Teste não está mais na célula de origem. Peça um ajuste ao líder.", "Paula Teste não está mais na célula de origem. Peça um ajuste ao líder."],
  ])("%s", async (detail, esperado) => {
    recusa(422, detail);
    await expect(approveRequest("fake", "s1")).rejects.toMatchObject({ status: 422, message: esperado });
    await expect(rejectRequest("fake", "s1", "Reveja.")).rejects.toMatchObject({ status: 422, message: esperado });
  });

  it("reenviar o que a Central já decidiu", async () => {
    recusa(409, "Só é possível reenviar solicitação em ajuste_solicitado");
    await expect(resubmitRequest("fake", "s1", {})).rejects.toMatchObject({
      status: 409,
      message: "Esta solicitação não está mais devolvida para ajuste. Feche e veja a situação dela na lista.",
    });
  });
});
