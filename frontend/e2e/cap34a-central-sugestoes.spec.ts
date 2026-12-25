import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";

import { HIDDEN_FEATURES } from "../src/lib/hidden-features";
import {
  API_URL,
  APP_URL,
  armBrowserSafety,
  expectCleanBrowser,
  harnessRequests,
  loginThroughUi,
  resetHarness,
  showHiddenFeatures,
} from "./support/helpers";

const cors = {
  "Access-Control-Allow-Origin": APP_URL,
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
};

async function json(route: Route, status: number, body: unknown) {
  await route.fulfill({
    status,
    headers: { ...cors, "Cache-Control": "no-store" },
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function mountPublishedCentralReads(page: Page) {
  await page.route(`${API_URL}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();

    if (method === "OPTIONS") {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    if (method === "GET" && path === "/cell-central/pending-reports") {
      await json(route, 200, { items: [], page: 1, page_size: 8 });
      return;
    }
    if (method === "GET" && path === "/cell-central/health") {
      await json(route, 200, { cells: [] });
      return;
    }
    if (method === "GET" && path === "/cell-requests") {
      await json(route, 200, { items: [], page: 1, pageSize: 8, total: 0 });
      return;
    }
    if (method === "GET" && path === "/multiplicacoes") {
      await json(route, 200, { pendentes: [], registradas: [] });
      return;
    }
    if (method === "GET" && path === "/cell-materials") {
      await json(route, 200, { items: [], page: 1, pageSize: 20, total: 0 });
      return;
    }
    if (method === "GET" && (path === "/contacts" || path === "/team")) {
      await json(route, 200, { items: [], page: 1, pageSize: 200, total: 0 });
      return;
    }
    await route.fallback();
  });
}

for (const width of [390, 1280]) {
  test(`sugestões por visita escondidas: a Central abre sem elas e sem consultar em ${width}px`, async ({ page, request }) => {
    test.skip(!HIDDEN_FEATURES.sugestoesPorVisita, "As sugestões por visita voltaram ao painel.");
    await page.setViewportSize({ width, height: 900 });
    await resetHarness(request, { publishedCentralSuggestions404: true });
    const safety = await armBrowserSafety(page);
    await mountPublishedCentralReads(page);
    await loginThroughUi(page);
    await page.goto("/#central-celula");

    await expect(page.getByRole("region", { name: "Hoje na Central" })).toBeVisible();
    await expect(page.getByText("Nenhuma exceção aberta.")).toBeVisible();
    await expect(page.getByText("Sugestões de vínculo por visita")).toHaveCount(0);
    const requests = await harnessRequests(request);
    expect(requests.some((entry) => entry.path === "/cell-central/visit-cell-suggestions")).toBe(false);
    expectCleanBrowser(safety);
  });
}

test.describe("CAP34a · Central: estado de indisponibilidade das sugestões", () => {
  test("modo contrato publicado (404): exibe estado neutro acessível sem alerta e preserva dashboard e abas", async ({
    page,
    request,
  }) => {
    await resetHarness(request, { publishedCentralSuggestions404: true });
    const safety = await armBrowserSafety(page);
    await showHiddenFeatures(page);
    // Sem a entrada de 200 ms do SupportReveal: o axe media "Totais da igreja" ainda meio transparente.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountPublishedCentralReads(page);

    await loginThroughUi(page);
    await page.goto("/#central-celula");

    const suggestions = page.getByRole("region", { name: "Sugestões de vínculo por visita" });
    await expect(suggestions).toBeVisible();
    await expect(suggestions.getByRole("status")).toContainText(
      "Sugestões de vínculo por visita indisponíveis nesta versão do servidor.",
    );
    await expect(suggestions.getByRole("alert")).toHaveCount(0);
    await expect(page.locator(".ops-v2 [role='alert']")).toHaveCount(0);
    await expect(suggestions).not.toContainText("Not Found");
    await expect(suggestions).not.toContainText("Nenhuma visita comprovada");

    // Dashboard e contadores da Central permanecem funcionais.
    await expect(page.getByRole("region", { name: "Hoje na Central" })).toBeVisible();
    await expect(page.getByText("Nenhuma exceção aberta.")).toBeVisible();
    await page.getByText("Totais da igreja", { exact: true }).click();
    await expect(page.getByRole("button", { name: /Relatórios pendentes/ })).toBeVisible();

    // Acessibilidade no estado neutro.
    const axe = await new AxeBuilder({ page }).include(".ops-v2").analyze();
    expect(axe.violations).toEqual([]);

    // Navegação entre abas preserva funcionamento.
    await page.getByRole("tab", { name: "Solicitações", exact: true }).click();
    await expect(page.getByRole("tabpanel", { name: "Solicitações", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Hoje", exact: true }).click();
    await expect(suggestions.getByRole("status")).toContainText(
      "Sugestões de vínculo por visita indisponíveis nesta versão do servidor.",
    );

    const requests = await harnessRequests(request);
    expect(
      requests.filter((entry) => entry.path === "/cell-central/visit-cell-suggestions"),
    ).toMatchObject([
      { method: "GET", status: 404 },
      { method: "GET", status: 404 },
    ]);
    expect(
      requests.some((entry) => entry.path === "/cell-central/dashboard" && entry.status === 200),
    ).toBe(true);

    const expected404 = /^Failed to load resource: the server responded with a status of 404\b/;
    expect(safety.consoleErrors.filter((message) => expected404.test(message))).toHaveLength(2);
    expectCleanBrowser({
      ...safety,
      consoleErrors: safety.consoleErrors.filter((message) => !expected404.test(message)),
    });
  });

  test("modo futuro positivo (200): renderiza sugestão sem alterar fluxo existente", async ({
    page,
    request,
  }) => {
    await resetHarness(request);
    const safety = await armBrowserSafety(page);
    await showHiddenFeatures(page);
    await mountPublishedCentralReads(page);
    await page.route(`${API_URL}/cell-central/visit-cell-suggestions*`, async (route) => {
      await json(route, 200, {
        items: [
          {
            pessoa_id: "cap34a-p1",
            pessoa_nome: "Visitante Futuro E2E",
            evento_id: "00000000-0000-4000-8000-000000000099",
            celula_id: "00000000-0000-4000-8000-000000000020",
            celula_nome: "Célula E2E",
            data_ocorrencia: "2026-10-16T22:30:00Z",
            revision: "rev-cap34a",
            blocked_reason: null,
            already_linked: false,
          },
        ],
        page: 1,
        page_size: 20,
        total: 1,
      });
    });

    await loginThroughUi(page);
    await page.goto("/#central-celula");

    const suggestions = page.getByRole("region", { name: "Sugestões de vínculo por visita" });
    await expect(suggestions).toContainText("Visitante Futuro E2E");
    await expect(suggestions).toContainText("Primeira visita comprovada");
    await expect(suggestions.getByRole("button", { name: "Revisar vínculo" })).toBeEnabled();
    await expect(suggestions.getByRole("alert")).toHaveCount(0);
    expectCleanBrowser(safety);
  });

  test("erro real 500 na coleção de sugestões continua exibindo alerta e retry", async ({
    page,
    request,
  }) => {
    await resetHarness(request);
    const safety = await armBrowserSafety(page);
    await showHiddenFeatures(page);
    await mountPublishedCentralReads(page);
    await page.route(`${API_URL}/cell-central/visit-cell-suggestions*`, async (route) => {
      await json(route, 500, { detail: "Falha interna sintética nas sugestões." });
    });

    await loginThroughUi(page);
    await page.goto("/#central-celula");

    const suggestions = page.getByRole("region", { name: "Sugestões de vínculo por visita" });
    await expect(suggestions.getByRole("alert")).toContainText("Falha interna sintética nas sugestões.");
    await expect(suggestions.getByRole("button", { name: "Atualizar sugestões" })).toBeVisible();
    await expect(suggestions).not.toContainText("indisponíveis nesta versão");

    const expected500 = /^Failed to load resource: the server responded with a status of 500\b/;
    expect(safety.consoleErrors.filter((message) => expected500.test(message))).toHaveLength(1);
    expectCleanBrowser({
      ...safety,
      consoleErrors: safety.consoleErrors.filter((message) => !expected500.test(message)),
    });
  });
});
