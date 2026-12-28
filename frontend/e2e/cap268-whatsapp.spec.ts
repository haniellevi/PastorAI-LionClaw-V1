import { expect, test } from "@playwright/test";

import { API_URL, APP_URL, armBrowserSafety, loginThroughUi, resetHarness } from "./support/helpers";

for (const width of [390, 1280]) {
  test(`conexão fechada informa o bloqueio em ${width}px`, async ({ page, request }, testInfo) => {
    await resetHarness(request);
    await armBrowserSafety(page);
    await page.setViewportSize({ width, height: 900 });
    await page.route((url) => url.origin === API_URL && url.pathname === "/whatsapp/connection", async (route) => {
      const headers = {
        "Access-Control-Allow-Origin": APP_URL,
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
      };
      if (route.request().method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers });
        return;
      }
      expect(route.request().method()).toBe("GET");
      await route.fulfill({
        headers,
        json: { numero: null, status: "offline", ultimaSync: null, gerenciamentoDisponivel: false },
      });
    });
    await loginThroughUi(page);
    await page.goto("/gestao/#whatsapp");
    await expect(page.getByText("Por enquanto, não dá para trocar o aparelho nem desconectar o número por aqui. Se precisar, fale com o suporte.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Conectar (ler QR code)", exact: true })).toBeDisabled();
    await page.screenshot({ path: testInfo.outputPath(`conexao-${width}.png`), fullPage: true });
  });
}

for (const width of [390, 1280]) {
  test(`resposta fechada informa o titular em ${width}px`, async ({ page, request }, testInfo) => {
    await resetHarness(request);
    expect((await request.post(`${API_URL}/__e2e/ux-inbox`)).ok()).toBeTruthy();
    await armBrowserSafety(page);
    await page.setViewportSize({ width, height: 900 });
    await page.route((url) => url.origin === API_URL && url.pathname === "/conversations/agent-status", async (route) => {
      const headers = {
        "Access-Control-Allow-Origin": APP_URL,
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
      };
      if (route.request().method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers });
        return;
      }
      expect(route.request().method()).toBe("GET");
      await route.fulfill({
        headers,
        json: { configured: true, ativo: true, pausedByChurch: false, respostaManualDisponivel: false },
      });
    });
    await loginThroughUi(page);
    await page.goto("/#inbox");
    await page.getByText("Contato B", { exact: true }).click();
    await expect(page.getByText("O envio pelo painel está fechado. A resposta sai pelo celular da igreja.")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Resposta ao contato" })).toBeDisabled();
    await page.screenshot({ path: testInfo.outputPath(`resposta-${width}.png`), fullPage: true });
  });
}
