// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { ChurchAiUsage } from "./ChurchAiUsage";

const fetchUsage = vi.hoisted(() => vi.fn());
vi.mock("@/lib/dashboard-api", () => ({ authedFetch: fetchUsage }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

it("limpa a leitura na troca de igreja e sinaliza servidor antigo ou acesso revogado", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  async function render(churchId: string) {
    await act(async () => root.render(createElement(ChurchAiUsage, {
      key: churchId, churchId, token: "synthetic",
    })));
  }
  async function load(response: Response) {
    fetchUsage.mockResolvedValueOnce(response);
    await act(async () => container.querySelector("button")!.click());
  }

  try {
    await render("igreja-a");
    await load(Response.json({ registros: 9, tokensEntrada: 10, tokensSaida: 20, custo: "oculto" }));
    expect(container.textContent).toContain("9 registros");
    expect(container.textContent).not.toContain("oculto");

    await render("igreja-b");
    expect(container.textContent).not.toContain("9 registros");
    for (const status of [404, 403]) {
      await load(new Response(null, { status }));
      expect(container.textContent).toContain("Uso indisponível");
    }
    expect(fetchUsage).toHaveBeenLastCalledWith("synthetic", "/igreja/uso-ia", {
      cache: "no-store", headers: { "X-Igreja-Id": "igreja-b" },
    });
  } finally {
    await act(async () => root.unmount());
  }
});
