import { expect, test } from "@playwright/test";

import { HIDDEN_FEATURES } from "../src/lib/hidden-features";
import {
  API_URL,
  APP_URL,
  E2E_USER,
  armBrowserSafety,
  expectCleanBrowser,
  expectDashboardContextReady,
  resetHarness,
} from "./support/helpers";

/**
 * O painel como ele sai do build: aqui nada é aberto à força. Quando uma aba voltar em
 * src/lib/hidden-features.ts, o teste dela deixa de rodar sozinho.
 */
const ABAS = [
  { parte: "universidadeVida", tela: "universidade-vida", nome: "Universidade da Vida", modulo: "consolidar", vistas: "Vistas do módulo Consolidar" },
  { parte: "capacitacaoDestino", tela: "capacitacao", nome: "Capacitação Destino", modulo: "g12", vistas: "Vistas do módulo Discipular" },
] as const;

test.beforeEach(async ({ request }) => resetHarness(request));

for (const { parte, tela, nome, modulo, vistas } of ABAS) {
  for (const width of [390, 1280]) {
    test(`${nome} escondida: some do módulo e o endereço guardado abre Hoje em ${width}px`, async ({ page }) => {
      test.skip(!HIDDEN_FEATURES[parte], "A aba voltou ao painel.");
      await page.setViewportSize({ width, height: 900 });
      const safety = await armBrowserSafety(page);
      await page.route(`${API_URL}/descendencias*`, (route) => route.fulfill({
        status: route.request().method() === "OPTIONS" ? 204 : 200,
        headers: { "Access-Control-Allow-Origin": APP_URL, "Access-Control-Allow-Headers": "Authorization, Content-Type" },
        contentType: "application/json",
        body: route.request().method() === "OPTIONS" ? undefined : "[]",
      }));

      // Endereço guardado, aberto antes de entrar.
      await page.goto(`/#${tela}`);
      await expect(page.getByRole("heading", { name: "Entre na sua igreja" })).toBeVisible();
      await page.getByLabel("E-mail").fill(E2E_USER.email);
      await page.getByRole("textbox", { name: "Senha", exact: true }).fill(E2E_USER.password);
      await page.getByRole("button", { name: "Entrar" }).click();
      await expectDashboardContextReady(page);
      await expect(page).toHaveURL(/#dashboard$/);

      // O módulo abre com as vizinhas e sem esta aba.
      await page.evaluate((hash) => { window.location.hash = hash; }, modulo);
      const abas = page.getByRole("navigation", { name: vistas, exact: true });
      await expect(abas.getByRole("link").first()).toBeVisible();
      await expect(abas.getByText(nome)).toHaveCount(0);

      // O mesmo endereço já dentro do painel: cai em Hoje uma vez só, sem laço.
      await page.evaluate((hash) => {
        const passos: string[] = [];
        (window as unknown as { passos: string[] }).passos = passos;
        window.addEventListener("hashchange", (event) => passos.push(new URL(event.newURL).hash));
        window.location.hash = hash;
      }, tela);
      await expectDashboardContextReady(page);
      await expect(page).toHaveURL(/#dashboard$/);
      expect(await page.evaluate(() => (window as unknown as { passos: string[] }).passos)).toEqual([`#${tela}`, "#dashboard"]);
      expectCleanBrowser(safety);
    });
  }
}
