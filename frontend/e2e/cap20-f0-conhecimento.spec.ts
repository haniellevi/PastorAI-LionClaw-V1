import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Route } from "@playwright/test";

import {
  API_URL,
  APP_URL,
  armBrowserSafety,
  expectCleanBrowser,
  harnessRequests,
  loginThroughUi,
  resetHarness,
} from "./support/helpers";

const cors = {
  "Access-Control-Allow-Origin": APP_URL,
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, headers: { ...cors, "Cache-Control": "no-store" }, contentType: "application/json", body: JSON.stringify(body) });
const expected404 = /^Failed to load resource: the server responded with a status of 404\b/;
const UNAVAILABLE = "Conhecimento oficial não está disponível nesta versão do servidor.";

test.describe("CAP20/21 F0 · Conhecimento: indisponibilidade honesta", () => {
  test("modo contrato publicado (404): estado neutro, busca desativada, Atualizar e navegação preservados", async ({ page, request }) => {
    await resetHarness(request, { publishedConhecimento404: true });
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);
    await page.goto("/#conhecimento");

    const screen = page.locator(".conhecimento-screen");
    await expect(page.getByRole("heading", { name: "Conhecimento oficial", level: 2 })).toBeVisible();
    await expect(screen.getByRole("status").filter({ hasText: UNAVAILABLE })).toBeVisible();
    await expect(screen).toHaveAttribute("aria-busy", "false");
    await expect(screen.getByRole("alert")).toHaveCount(0);
    await expect(screen).not.toContainText("Not Found");
    await expect(screen).not.toContainText("Carregando documentos");
    await expect(screen).not.toContainText("Nenhum documento disponível");
    await expect(screen.getByRole("button", { name: "Criar rascunho" })).toHaveCount(0);
    const search = page.getByLabel("Buscar nos documentos publicados");
    await expect(search).toBeVisible();
    await expect(search).toBeDisabled();
    await expect(search).toHaveAccessibleDescription(/A busca fica disponível quando os documentos oficiais estiverem disponíveis/);
    await expect(screen.getByRole("button", { name: "Buscar", exact: true })).toBeDisabled();
    await expect(page.getByRole("navigation").getByRole("link", { name: /Conhecimento oficial/ }).first()).toBeVisible();

    const axe = await new AxeBuilder({ page }).include(".conhecimento-screen").analyze();
    expect(axe.violations).toEqual([]);

    const refresh = screen.getByRole("button", { name: "Atualizar", exact: true });
    await expect(refresh).toBeEnabled();
    await refresh.click();
    await expect(screen).toHaveAttribute("aria-busy", "false");
    await expect(screen.getByRole("status").filter({ hasText: UNAVAILABLE })).toBeVisible();

    const reads = (await harnessRequests(request)).filter((entry) => entry.path.startsWith("/conhecimento/"));
    expect(reads).toMatchObject([
      { method: "GET", path: "/conhecimento/documentos", status: 404 },
      { method: "GET", path: "/conhecimento/documentos", status: 404 },
    ]);
    expect(safety.consoleErrors.filter((message) => expected404.test(message))).toHaveLength(2);
    expectCleanBrowser({ ...safety, consoleErrors: safety.consoleErrors.filter((message) => !expected404.test(message)) });
  });

  test("contrato futuro: documentos 200 e busca 404 mostram busca indisponível, não ausência de trecho", async ({ page, request }) => {
    await resetHarness(request);
    const safety = await armBrowserSafety(page);
    await page.route(`${API_URL}/conhecimento/**`, async (route) => {
      if (route.request().method() === "OPTIONS") { await route.fulfill({ status: 204, headers: cors }); return; }
      const path = new URL(route.request().url()).pathname;
      if (path === "/conhecimento/documentos") await json(route, 200, { pode_criar: false, responsavel_id: null, documentos: [] });
      else if (path === "/conhecimento/busca") await json(route, 404, { detail: "Not Found" });
      else await json(route, 500, { detail: "rota inesperada no teste" });
    });
    await loginThroughUi(page);
    await page.goto("/#conhecimento");

    const screen = page.locator(".conhecimento-screen");
    await expect(screen.getByText("Nenhum documento disponível para seu acesso.")).toBeVisible();
    await expect(screen).not.toContainText(UNAVAILABLE);
    await page.getByLabel("Buscar nos documentos publicados").fill("acolhimento");
    await screen.getByRole("button", { name: "Buscar", exact: true }).click();
    await expect(screen.getByRole("status").filter({ hasText: "Busca indisponível nesta versão do servidor." })).toBeVisible();
    await expect(screen).not.toContainText("Nenhum trecho autorizado");
    await expect(screen.getByRole("alert")).toHaveCount(0);
    await expect(screen).not.toContainText("Not Found");

    expect(safety.consoleErrors.filter((message) => expected404.test(message))).toHaveLength(1);
    expectCleanBrowser({ ...safety, consoleErrors: safety.consoleErrors.filter((message) => !expected404.test(message)) });
  });

  test("erro real 500 na coleção de documentos continua alerta", async ({ page, request }) => {
    await resetHarness(request);
    const safety = await armBrowserSafety(page);
    await page.route(`${API_URL}/conhecimento/**`, async (route) => {
      if (route.request().method() === "OPTIONS") { await route.fulfill({ status: 204, headers: cors }); return; }
      await json(route, 500, { detail: "Falha interna sintética do conhecimento." });
    });
    await loginThroughUi(page);
    await page.goto("/#conhecimento");

    const screen = page.locator(".conhecimento-screen");
    await expect(screen.getByRole("alert")).toContainText("Falha interna sintética do conhecimento.");
    await expect(screen).not.toContainText(UNAVAILABLE);
    await expect(page.getByLabel("Buscar nos documentos publicados")).toBeEnabled();
    const expected500 = /^Failed to load resource: the server responded with a status of 500\b/;
    expect(safety.consoleErrors.filter((message) => expected500.test(message))).toHaveLength(1);
    expectCleanBrowser({ ...safety, consoleErrors: safety.consoleErrors.filter((message) => !expected500.test(message)) });
  });
});
