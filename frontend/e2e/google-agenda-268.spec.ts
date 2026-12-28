import { expect, test } from "@playwright/test";
import { API_URL, APP_URL, armBrowserSafety, loginThroughUi, resetHarness } from "./support/helpers";

for (const width of [390, 1280]) {
  test(`Google Agenda manual em ${width}px`, async ({ page, request }, info) => {
    await resetHarness(request);
    await armBrowserSafety(page);
    await page.setViewportSize({ width, height: 900 });
    let enabled = false;
    let revoked = false;
    const imported = new Set<string>();
    await page.route((url) => url.origin === API_URL && /^\/calendar\/(status|list|import)$/.test(url.pathname), async (route) => {
      const headers = {
        "Access-Control-Allow-Origin": APP_URL,
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      };
      const respond = (json: object, status = 200) => route.fulfill({ headers, json, status });
      if (route.request().method() === "OPTIONS") return route.fulfill({ headers, status: 204 });
      if (!enabled) return respond({}, 503);
      const connection = { connected: true, calendarId: "fixture", connectionVersion: "fixture" };
      switch (new URL(route.request().url()).pathname) {
        case "/calendar/status":
          return respond(connection);
        case "/calendar/list":
          return respond({ ...connection, calendars: [{ id: "fixture", summary: "Agenda fictícia" }] });
        default: {
          expect(route.request().method()).toBe("POST");
          if (revoked) return respond({ detail: "Reconecte a agenda do Google" }, 409);
          const created = Number(!imported.has("event-fixture"));
          imported.add("event-fixture");
          return respond({ created, skipped: 1 - created });
        }
      }
    });
    await loginThroughUi(page);
    await page.goto("/gestao/#integracoes");
    await expect(page.getByText("Por enquanto, a importação do Google Agenda está indisponível. A Agenda do painel continua funcionando.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Conectar Google Agenda" })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`fechada-${width}.png`) });
    enabled = true;
    await page.reload();
    const button = page.getByRole("button", { name: "Importar eventos do Google" });
    await expect(button).toBeVisible();
    expect(imported.size).toBe(0);
    await button.click();
    await expect(page.getByText(/1 evento\(s\) importado/)).toBeVisible();
    await button.click();
    await expect(page.getByText(/Nada novo/)).toBeVisible();
    expect(imported.size).toBe(1);
    await page.screenshot({ path: info.outputPath(`repeticao-${width}.png`) });
    revoked = true;
    await page.reload();
    await button.click();
    await expect(page.getByRole("alert").filter({ hasText: /Conecte a agenda/ })).toBeVisible();
    await expect(page.getByText(/1 evento\(s\) importado/)).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`revogacao-${width}.png`) });
  });
}

test("conclusão envia o segredo e o cookie HTTP do navegador que retornou", async ({ page, request }) => {
  await resetHarness(request);
  await armBrowserSafety(page);
  let completed = false;
  await page.route((url) => url.origin === API_URL && /^\/calendar\/(status|list|connect|connect\/finish|callback)$/.test(url.pathname), async (route) => {
    const path = new URL(route.request().url()).pathname;
    const headers = {
      "Access-Control-Allow-Origin": APP_URL,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    };
    if (route.request().method() === "OPTIONS") return route.fulfill({ headers, status: 204 });
    if (path === "/calendar/callback") {
      return route.fulfill({ status: 303, headers: {
        location: `${APP_URL}/gestao/#integracoes/callback/ready`,
        "set-cookie": "__Host-calendar-return-fixture=fixture-proof; Path=/; HttpOnly; Secure; SameSite=None",
      } });
    }
    if (path === "/calendar/connect") return route.fulfill({ headers, json: {
      authUrl: `${API_URL}/calendar/callback`,
      flowSecret: "fixture-start",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } });
    if (path === "/calendar/connect/finish") {
      const hasSecret = route.request().postDataJSON()?.flowSecret === "fixture-start";
      const hasCookie = (await route.request().headerValue("cookie"))?.includes("__Host-calendar-return-fixture=fixture-proof");
      completed = Boolean(hasSecret && hasCookie);
      return route.fulfill({ headers, status: completed ? 200 : 409, json: {
        status: "conectado", connected: completed, googleAccountEmail: "agenda@example.invalid",
      } });
    }
    return route.fulfill({ headers, json: { connected: completed, calendars: [] } });
  });
  await loginThroughUi(page);
  await page.goto("/gestao/#integracoes");
  await page.getByRole("textbox", { name: /Qual conta Google/ }).fill("agenda@example.invalid");
  await page.getByRole("button", { name: "Conectar Google Agenda" }).click();
  await expect(page.getByText("Conectado como")).toBeVisible();
  expect(completed).toBe(true);
  expect(await page.evaluate(() => Object.keys(localStorage).some((key) => key.startsWith("gcal_flow_v3:")))).toBe(false);
});
