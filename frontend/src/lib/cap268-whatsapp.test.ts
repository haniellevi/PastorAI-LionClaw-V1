import { afterEach, expect, it, vi } from "vitest";

import { fetchConnection } from "./whatsapp-api";

afterEach(() => vi.unstubAllGlobals());

it.each([undefined, false, true])("preserva disponibilidade %s do servidor", async (value) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ status: "offline", gerenciamentoDisponivel: value }),
  }));
  const result = await fetchConnection("token-ficticio");
  expect(result.gerenciamentoDisponivel).toBe(value);
  expect(result.status).toBe("offline");
});
