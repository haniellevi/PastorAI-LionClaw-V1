import { afterEach, describe, expect, it, vi } from "vitest";

import { approveRequest, rejectRequest } from "./cell-requests-api";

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
    ["Quem originou a solicitação não pode decidi-la (segregação 3.1)", "Quem originou a solicitação não pode decidi-la"],
    ["Solicitação não está aguardando aprovação", "Solicitação não está aguardando aprovação"],
    ["Paula Teste não está mais na célula de origem. Peça um ajuste ao líder.", "Paula Teste não está mais na célula de origem. Peça um ajuste ao líder."],
  ])("%s", async (detail, esperado) => {
    recusa(422, detail);
    await expect(approveRequest("fake", "s1")).rejects.toMatchObject({ status: 422, message: esperado });
    await expect(rejectRequest("fake", "s1", "Reveja.")).rejects.toMatchObject({ status: 422, message: esperado });
  });
});
