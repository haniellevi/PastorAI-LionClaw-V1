// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { MountedDataRequests } from "./MountedDataRequests";

const session = vi.hoisted(() => ({
  status: "authenticated",
  token: "fixture",
  user: { churchId: "igreja-ficticia", appUserId: "conta-ficticia", roles: ["admin"] },
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => session }));

it("consulta só a capacidade até clicar e preserva admin sem ficha própria", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const fetcher = vi.fn()
    .mockResolvedValueOnce({ ok: false, status: 404 })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ disponivel: false, titular: false, admin: false }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ disponivel: true, titular: false, admin: true }) })
    .mockResolvedValueOnce({ ok: true, json: async () => [] });
  vi.stubGlobal("fetch", fetcher);
  try {
    await act(async () => root.render(<MountedDataRequests />));
    expect(host.textContent).toBe("");
    session.token = "fechada";
    await act(async () => root.render(<MountedDataRequests />));
    expect(host.textContent).toBe("");
    session.token = "admin";
    await act(async () => root.render(<MountedDataRequests admin />));
    expect(host.querySelector("button")?.textContent).toBe("Pedidos sobre dados pessoais");
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(
      Array(3).fill("/pedidos-dados/capacidade"),
    );
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toContain("Nenhum pedido nesta página.");
    expect(new URL(fetcher.mock.calls[3]?.[0]).pathname).toBe("/pedidos-dados/admin");
    session.status = "unauthenticated";
    await act(async () => root.render(<MountedDataRequests admin />));
    expect(host.textContent).toBe("");
    expect(fetcher).toHaveBeenCalledTimes(4);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
