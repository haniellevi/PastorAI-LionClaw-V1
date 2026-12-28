import { expect, test } from "@playwright/test";
import { API_URL, APP_URL, armBrowserSafety, expectCleanBrowser, loginThroughUi, resetHarness } from "./support/helpers";

test.beforeEach(async ({ request }) => resetHarness(request));

for (const width of [390, 1280]) {
  test(`Jornada preserva seleção após recusa em ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 960 });
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);
    let tentativas = 0;
    await page.route(`${API_URL}/pipeline/jornada/**`, async route => {
      const headers = { "Access-Control-Allow-Origin": APP_URL,
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Allow-Methods": "GET, PUT, OPTIONS" };
      const request = route.request();
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      if (request.method() === "PUT") {
        tentativas++;
        expect(request.postDataJSON()).toEqual({ liderId: "lider-exemplo" });
        return route.fulfill({ status: 409, headers, json: { detail: "O líder precisa ter o Reencontro marcado" } });
      }
      const lideres = new URL(request.url()).searchParams.get("lideres") === "true";
      return route.fulfill({ headers, json: lideres
        ? [{ id: "lider-exemplo", nome: "Líder de exemplo", etapa: "discipular", lider_id: null }]
        : [{ id: "pessoa-exemplo", nome: "Pessoa de exemplo", etapa: "consolidar", lider_id: null }] });
    });
    await page.route(`${API_URL}/descendencias*`, route => route.fulfill({
      headers: { "Access-Control-Allow-Origin": APP_URL, "Access-Control-Allow-Headers": "Authorization",
        "Access-Control-Allow-Methods": "GET, OPTIONS" }, json: [],
    }));
    await page.goto("/#g12");
    const gestao = page.getByRole("region", { name: "Gerenciar Jornada" });
    await gestao.getByRole("button", { name: "Buscar", exact: true }).click();
    await gestao.getByRole("combobox", { name: "Pessoa", exact: true }).selectOption("pessoa-exemplo");
    await expect(gestao.getByRole("combobox", { name: "Etapa" })).toHaveValue("consolidar");
    await expect(gestao.getByRole("button", { name: "Salvar etapa" })).toBeDisabled();
    await gestao.getByRole("button", { name: "Buscar líderes" }).click();
    await gestao.getByRole("combobox", { name: "Líder ministerial" }).selectOption("lider-exemplo");
    await gestao.getByRole("button", { name: "Salvar líder" }).click();
    await expect(gestao.getByRole("alert")).toContainText("O líder precisa ter o Reencontro marcado");
    await expect(gestao.getByRole("combobox", { name: "Pessoa", exact: true })).toHaveValue("pessoa-exemplo");
    expect(tentativas).toBe(1);
    await page.screenshot({ path: testInfo.outputPath(`jornada-${width}.png`), fullPage: true });
    expectCleanBrowser({ ...safety, consoleErrors: safety.consoleErrors.filter(message =>
      !message.startsWith("Failed to load resource: the server responded with a status of 409")) });
  });
}
