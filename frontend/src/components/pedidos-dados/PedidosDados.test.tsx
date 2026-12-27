// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { PedidosDados } from "./PedidosDados";

it("mantém as duas telas ocultas em servidor anterior e limpa ao trocar sessão", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const fetcher = vi.fn().mockResolvedValue({ ok: false, status: 404 });
  vi.stubGlobal("fetch", fetcher);
  try {
    for (const admin of [false, true]) {
      await act(async () => root.render(<PedidosDados base="" token="ficticio"
        sessionScope={String(admin)} admin={admin} />));
      expect(host.textContent).toBe("");
    }
    fetcher.mockResolvedValue({
      ok: true, json: async () => ({ disponivel: true, titular: true, admin: false }),
    });
    await act(async () => root.render(<PedidosDados base="" token="segunda-sessao" sessionScope="outra" />));
    expect(host.textContent).toContain("Registrar pedido");
    expect(fetcher.mock.calls.every(([url]) => url === "/pedidos-dados/capacidade")).toBe(true);
    await act(async () => root.render(<PedidosDados base="" token="" sessionScope="" />));
    expect(host.textContent).toBe("");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
