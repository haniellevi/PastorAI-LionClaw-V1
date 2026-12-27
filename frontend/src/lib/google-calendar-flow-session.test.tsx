// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AuthProvider, useAuth } from "./auth-context";
import { googleFlowSessionGeneration, readFlow, writeFlow } from "./google-calendar-flow";

vi.mock("./api", async (original) => ({
  ...await original<typeof import("./api")>(),
  fetchBootstrap: async () => ({
    user: { appUserId: "fixture-a", churchId: "fixture-church", roles: ["admin"], nome: "Fixture" },
    permissions: null,
  }),
}));
vi.mock("@/components/shell/AppShell", () => ({ AppShell: () => null }));
vi.mock("@/components/dashboard/DashboardScreen", () => ({ DashboardScreen: () => null }));

it.each(["logout", "expireSession"] as const)(
  "%s invalida o fluxo quando só outra tela está montada",
  async (action) => {
    window.localStorage.setItem("pastorai:token", "fixture-session");
    const root = createRoot(document.createElement("div"));
    let auth: ReturnType<typeof useAuth> | undefined;
    function OtherScreen() {
      auth = useAuth();
      return null;
    }
    try {
      await act(async () => root.render(<AuthProvider><OtherScreen /></AuthProvider>));
      expect(auth?.status).toBe("authenticated");
      const generation = googleFlowSessionGeneration();
      expect(writeFlow("fixture-a", { secret: "fixture", expiresAt: Date.now() + 60000 })).toBe(true);
      await act(async () => auth?.[action]());
      expect(readFlow("fixture-a")).toBeNull();
      expect(googleFlowSessionGeneration()).not.toBe(generation);
    } finally {
      await act(async () => root.unmount());
      window.localStorage.removeItem("pastorai:token");
    }
  },
);
