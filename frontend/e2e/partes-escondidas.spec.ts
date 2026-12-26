import { expect, test, type Page } from "@playwright/test";

import type { Contact } from "../src/lib/contacts-api";
import { HIDDEN_FEATURES } from "../src/lib/hidden-features";
import {
  API_URL,
  APP_URL,
  E2E_USER,
  armBrowserSafety,
  expectCleanBrowser,
  expectDashboardContextReady,
  loginThroughUi,
  resetHarness,
} from "./support/helpers";

/**
 * O painel como ele sai do build: aqui nada é aberto à força. Quando uma parte voltar em
 * src/lib/hidden-features.ts, o teste dela deixa de rodar sozinho.
 */
const ABAS = [
  { parte: "universidadeVida", tela: "universidade-vida", nome: "Universidade da Vida", modulo: "consolidar", vistas: "Vistas do módulo Consolidar" },
  { parte: "capacitacaoDestino", tela: "capacitacao", nome: "Capacitação Destino", modulo: "g12", vistas: "Vistas do módulo Discipular" },
] as const;

/** Responde um caminho da API com um corpo inventado. */
async function simular(page: Page, caminho: string, corpo: unknown) {
  await page.route(`${API_URL}${caminho}`, (route) => {
    const preflight = route.request().method() === "OPTIONS";
    return route.fulfill({
      status: preflight ? 204 : 200,
      headers: { "Access-Control-Allow-Origin": APP_URL, "Access-Control-Allow-Headers": "Authorization, Content-Type" },
      contentType: "application/json",
      body: preflight ? undefined : JSON.stringify(corpo),
    });
  });
}

test.beforeEach(async ({ request }) => resetHarness(request));

for (const { parte, tela, nome, modulo, vistas } of ABAS) {
  for (const width of [390, 1280]) {
    test(`${nome} escondida: some do módulo e o endereço guardado abre Hoje em ${width}px`, async ({ page }) => {
      test.skip(!HIDDEN_FEATURES[parte], "A aba voltou ao painel.");
      await page.setViewportSize({ width, height: 900 });
      const safety = await armBrowserSafety(page);
      await simular(page, "/descendencias*", []);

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

for (const width of [390, 1280]) {
  test(`Consolidar sem o bloco da Universidade da Vida: quem concluiu continua na lista em ${width}px`, async ({ page }) => {
    test.skip(!HIDDEN_FEATURES.universidadeVida, "A Universidade da Vida voltou ao painel.");
    const concluida: Contact = {
      id: "consolidar-concluida", nome: "Paula Laboratório", telefone: "5500000000000", email: null, genero: null,
      tipo: "membro", etapa: "consolidar", subetapa: "consolidado", acompanhamento: "consolidado", semInteresse: false,
      semInteresseMotivo: null, presencasCelula: 0, aceitouJesus: true, celulaId: null, liderId: null,
      aptoLider: false, liderDeCelula: false, arquivada: false,
    };
    await page.setViewportSize({ width, height: 900 });
    const safety = await armBrowserSafety(page);
    await simular(page, "/pipeline*", { items: [concluida], page: 1, pageSize: 50, total: 1 });
    await loginThroughUi(page);
    await page.evaluate(() => { window.location.hash = "consolidar"; });

    const linha = page.locator(".people-table tbody tr").filter({ hasText: concluida.nome });
    await expect(linha).toBeVisible();
    await expect(linha.getByText("Consolidado", { exact: true })).toBeVisible();
    await expect(page.getByText("Universidade da Vida")).toHaveCount(0);
    await expect(page.getByText("Abrir turma da UV")).toHaveCount(0);
    expectCleanBrowser(safety);
  });

  test(`Consolidação Individual e Responsabilidades não citam UV nem Capacitação Destino escondidas em ${width}px`, async ({ page }) => {
    test.skip(!HIDDEN_FEATURES.universidadeVida || !HIDDEN_FEATURES.capacitacaoDestino, "UV ou Capacitação Destino voltou ao painel.");
    await page.setViewportSize({ width, height: 900 });
    const safety = await armBrowserSafety(page);
    await simular(page, "/pipeline*", { items: [], page: 1, pageSize: 50, total: 0 });
    await simular(page, "/responsabilidades/capacidades*", { escrita_habilitada: false, retificacao_disponivel: false });
    await simular(page, "/responsabilidades*", []);
    await loginThroughUi(page);

    await page.evaluate(() => { window.location.hash = "consol-individual"; });
    await expect(page.getByRole("heading", { name: "Consolidação individual", exact: true })).toBeVisible();
    await page.getByText("Como funciona a trilha", { exact: true }).click();
    await expect(page.getByText("Concluídas todas as visitas, a pessoa é marcada como consolidada individual no registro.")).toBeVisible();
    await expect(page.getByText("Universidade da Vida")).toHaveCount(0);

    await page.evaluate(() => { window.location.hash = "responsabilidades"; });
    await expect(page.getByRole("heading", { name: "Responsabilidades", exact: true })).toBeVisible();
    const opcoes = await page.locator("#filtro-setor option").allTextContents();
    expect(opcoes).not.toContain("Universidade da Vida");
    expect(opcoes).not.toContain("Capacitação Destino");
    expectCleanBrowser(safety);
  });
}
