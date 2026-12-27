// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { observeGoogleFlowSession, readFlow, writeFlow } from "./google-calendar-flow";

afterEach(() => {
  observeGoogleFlowSession(null);
  window.localStorage.clear();
  vi.useRealTimers();
});

it("limpa na saída sem depender do card e preserva armazenamento alheio", () => {
  observeGoogleFlowSession({ id: "fixture-a", token: "fixture-token" });
  window.localStorage.setItem("unrelated", "keep");
  writeFlow("fixture-a", { secret: "old", expiresAt: Date.now() + 1000 });
  observeGoogleFlowSession(null);
  expect(readFlow("fixture-a")).toBeNull();
  expect(window.localStorage.getItem("unrelated")).toBe("keep");
});

it("expira sem card e limpa no primeiro acesso após suspensão", () => {
  vi.useFakeTimers();
  observeGoogleFlowSession({ id: "fixture-a", token: "fixture-token" });
  writeFlow("fixture-a", { secret: "old", expiresAt: Date.now() + 1000 });
  vi.advanceTimersByTime(1000);
  expect(window.localStorage.getItem("gcal_flow_v3:fixture-a")).toBeNull();

  window.localStorage.setItem("gcal_flow_v3:fixture-a", JSON.stringify({
    secret: "expired-while-closed", expiresAt: Date.now() - 1,
  }));
  observeGoogleFlowSession(undefined);
  expect(window.localStorage.getItem("gcal_flow_v3:fixture-a")).toBeNull();
});

it("troca de conta encerra o fluxo antigo e mantém o da conta seguinte", () => {
  observeGoogleFlowSession({ id: "fixture-a", token: "fixture-a" });
  writeFlow("fixture-a", { secret: "old", expiresAt: Date.now() + 1000 });
  writeFlow("fixture-b", { secret: "new", expiresAt: Date.now() + 1000 });
  observeGoogleFlowSession({ id: "fixture-b", token: "fixture-b" });
  expect(readFlow("fixture-a")).toBeNull();
  expect(readFlow("fixture-b")?.secret).toBe("new");
});

it("vencimento atrasado não remove um fluxo substituto na mesma chave", () => {
  vi.useFakeTimers();
  observeGoogleFlowSession({ id: "fixture-a", token: "fixture-token" });
  writeFlow("fixture-a", { secret: "old", expiresAt: Date.now() + 1000 });
  window.localStorage.setItem("gcal_flow_v3:fixture-a", JSON.stringify({
    secret: "new", expiresAt: Date.now() + 3000,
  }));
  vi.advanceTimersByTime(1000);
  expect(readFlow("fixture-a")?.secret).toBe("new");
});
