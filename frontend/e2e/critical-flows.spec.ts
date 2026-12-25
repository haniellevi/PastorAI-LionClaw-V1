import { expect, test } from "@playwright/test";

import {
  armBrowserSafety,
  attachJson,
  attachM09OutcomeSnapshot,
  expectDashboardContextReady,
  expectCleanBrowser,
  harnessRequests,
  LOCAL_TOKEN,
  loginThroughUi,
  percentile75,
  resetHarness,
  resourceTimeline,
} from "./support/helpers";

const DASHBOARD_PATHS = [
  "/work-queue/snapshot",
  "/team/lookup",
  "/cells",
  "/dashboard/overview",
];

function dashboardRequests(
  requests: Awaited<ReturnType<typeof harnessRequests>>,
) {
  return requests.filter((entry) => DASHBOARD_PATHS.includes(entry.path));
}

function expectParallelDashboardReads(
  requests: Awaited<ReturnType<typeof harnessRequests>>,
): void {
  const reads = dashboardRequests(requests);
  expect(reads).toHaveLength(4);
  const starts = reads.map((entry) => entry.startedAt);
  expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(100);
}

test.afterEach(async ({ page, request }, testInfo) => {
  await attachM09OutcomeSnapshot(page, request, testInfo);
});

test.describe("M09 · gates críticos locais e sem efeitos externos", () => {
  test("login novo dá feedback imediato e carrega o dashboard sem /auth/me", async ({
    page,
    request,
  }, testInfo) => {
    await resetHarness(request, {performance:true});
    const safety = await armBrowserSafety(page);

    const metrics = await loginThroughUi(page);
    await expect(page.getByRole("region", { name: "Pendências da Central" }))
      .toContainText("Nenhuma pendência da Central agora.");
    const requests = await harnessRequests(request);
    expect(requests.filter(entry => entry.path === "/cell-central/dashboard"))
      .toMatchObject([{ method: "GET", status: 200 }]);
    const auth = requests.find(
      (entry) => entry.method === "POST" && entry.path === "/auth/login",
    );
    expect(auth).toBeDefined();
    expect(requests.some((entry) => entry.path === "/auth/me")).toBe(false);
    expectParallelDashboardReads(requests);

    const firstDashboardStart = Math.min(
      ...dashboardRequests(requests).map((entry) => entry.startedAt),
    );
    expect(firstDashboardStart).toBeGreaterThanOrEqual((auth?.finishedAt ?? 0) - 10);
    expect(metrics.feedbackMs).toBeLessThan(500);
    expect(metrics.dashboardCompleteMs).toBeLessThan(4_000);
    expectCleanBrowser(safety);

    await attachJson(testInfo, "fresh-login-baseline", {
      metrics,
      requests,
      resources: await resourceTimeline(page),
      browserSafety: safety,
    });
  });

  test("sessão restaurada valida bootstrap antes dos dados e preserva leituras paralelas", async ({
    page,
    request,
  }, testInfo) => {
    await resetHarness(request, {performance:true});
    const safety = await armBrowserSafety(page);
    await page.addInitScript((token) => {
      window.localStorage.setItem("pastorai:token", token);
    }, LOCAL_TOKEN);

    const startedAt = Date.now();
    await page.goto("/#dashboard", { waitUntil: "domcontentloaded" });
    await expectDashboardContextReady(page);
    const dashboardCompleteMs = Date.now() - startedAt;

    const requests = await harnessRequests(request);
    const auth = requests.find(
      (entry) => entry.method === "GET" && entry.path === "/auth/bootstrap",
    );
    expect(auth).toBeDefined();
    expect(requests.filter(entry => entry.path === "/auth/bootstrap")).toHaveLength(1);
    expect(requests.some(entry => entry.path === "/auth/me" || entry.path === "/roles/permissions")).toBe(false);
    expect(requests.some((entry) => entry.path === "/auth/login")).toBe(false);
    expectParallelDashboardReads(requests);
    const firstDashboardStart = Math.min(
      ...dashboardRequests(requests).map((entry) => entry.startedAt),
    );
    expect(firstDashboardStart).toBeGreaterThanOrEqual((auth?.finishedAt ?? 0) - 10);
    expect(dashboardCompleteMs).toBeLessThan(4_000);
    expectCleanBrowser(safety);

    await attachJson(testInfo, "restored-session-baseline", {
      dashboardCompleteMs,
      requests,
      resources: await resourceTimeline(page),
      browserSafety: safety,
    });
  });

  test("idle não baixa Agenda e fila de 1.005 itens confirma 42 páginas sem coleta duplicada", async ({page,request},testInfo) => {
    await resetHarness(request,{performance:true,queueSize:1005});
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);
    await expect(page.getByText("25 de 1005 ações carregadas. Completando a fila.")).toBeVisible();
    await expect(page.getByText(/Completando a fila\./)).toHaveCount(0,{timeout:15_000});
    // Exceeds the former automatic Agenda preload delay, without pointer intent.
    await page.waitForTimeout(6500);
    const requests = await harnessRequests(request);
    const queueReads = requests.filter(entry => entry.path === "/work-queue/snapshot");
    expect(queueReads).toHaveLength(42);
    expect(queueReads.filter(entry => new URLSearchParams(entry.query).get("revision"))).toHaveLength(40);
    expect(requests.some(entry => entry.path === "/work-queue")).toBe(false);
    expect(requests.filter(entry => entry.path === "/events").every(entry => new URLSearchParams(entry.query).get("pageSize") === "6")).toBe(true);
    expectCleanBrowser(safety);
    await attachJson(testInfo,"snapshot-1005-budget",{queueReads,requests,limit:"synthetic loopback, no production measurement"});
  });

  test("backend anterior mantém restauração e fallback de fila", async ({page,request}) => {
    await resetHarness(request);
    await armBrowserSafety(page);
    await page.addInitScript(token => window.localStorage.setItem("pastorai:token",token),LOCAL_TOKEN);
    await page.goto("/#dashboard",{waitUntil:"domcontentloaded"});
    await expectDashboardContextReady(page);
    const requests = await harnessRequests(request);
    expect(requests.some(entry => entry.path === "/auth/bootstrap" && entry.status === 404)).toBe(true);
    expect(requests.some(entry => entry.path === "/auth/me" && entry.status === 200)).toBe(true);
    expect(requests.some(entry => entry.path === "/work-queue/snapshot" && entry.status === 404)).toBe(true);
    expect(requests.some(entry => entry.path === "/work-queue" && entry.status === 200)).toBe(true);
  });

  test("navegação aquecida mantém feedback imediato e p75 completo abaixo de 1 s", async ({
    page,
    request,
  }, testInfo) => {
    await resetHarness(request, {performance:true});
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);

    const agenda = page.getByRole("link", { name: "Agenda", exact: true });
    const dashboard = page.getByRole("link", { name: "Painel de Hoje", exact: true });

    // Aquecimento explícito: pointer/hover dispara chunk + dados, depois a tela
    // é visitada uma vez antes das amostras que entram no p75.
    await agenda.hover();
    await agenda.click();
    await expect(page.getByText(/^Nenhum evento em /)).toBeVisible();
    await dashboard.click();
    await expectDashboardContextReady(page);

    const samples: Array<{ feedbackMs: number; completeMs: number }> = [];
    for (let index = 0; index < 8; index += 1) {
      const started = await page.evaluate(() => performance.now());
      await agenda.click();
      await expect(page.getByRole("heading", { name: "Agenda da Igreja" })).toBeVisible();
      const feedbackAt = await page.evaluate(() => performance.now());
      await expect(page.getByText(/^Nenhum evento em /)).toBeVisible();
      const completeAt = await page.evaluate(() => performance.now());
      samples.push({
        feedbackMs: feedbackAt - started,
        completeMs: completeAt - started,
      });

      await dashboard.click();
      await expectDashboardContextReady(page);
    }

    const feedbackP75 = percentile75(samples.map((sample) => sample.feedbackMs));
    const completeP75 = percentile75(samples.map((sample) => sample.completeMs));
    expect(feedbackP75).toBeLessThan(250);
    expect(completeP75).toBeLessThan(1_000);
    expectCleanBrowser(safety);
    await attachJson(testInfo, "warm-navigation-baseline", {
      samples,
      feedbackP75,
      completeP75,
      browserSafety: safety,
    });
  });

  test("troca de modelo usa apenas o mock local e confirma o PUT esperado", async ({
    page,
    request,
  }, testInfo) => {
    await resetHarness(request, {performance:true});
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);
    await page.goto("/gestao#agente", { waitUntil: "domcontentloaded" });

    await expect(page.getByText("Credencial ativa")).toBeVisible();
    await page.getByRole("button", { name: "Credencial LLM" }).click();
    await page.getByLabel("Modelo").selectOption("gpt-5.6-terra");
    await page.getByRole("button", { name: "Salvar modelo" }).click();
    await expect(page.getByText("Modelo validado e atualizado.")).toBeVisible();

    const requests = await harnessRequests(request);
    const updates = requests.filter(
      (entry) => entry.method === "PUT" && entry.path === "/agent/model",
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]?.body).toEqual({ modelo: "gpt-5.6-terra" });
    expectCleanBrowser(safety);
    await attachJson(testInfo, "model-switch-evidence", {
      requests: updates,
      browserSafety: safety,
    });
  });

  test("confirma conversa no perfil sem expor código em URL, storage ou log", async ({
    page,
    request,
  }, testInfo) => {
    await resetHarness(request, {performance:true});
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);
    await page.goto("/#perfil", { waitUntil: "domcontentloaded" });

    const code = page.getByLabel("Código recebido no WhatsApp");
    await expect(code).toBeVisible();
    await expect(page.getByText("consulte meu vínculo", { exact: false })).toBeVisible();
    await code.fill("7c9e68c2-2a43-4953-a62d-917d80628b41");
    await code.press("Tab");
    await expect(page.getByRole("button", { name: "Confirmar conversa" })).toBeFocused();
    await page.getByRole("button", { name: "Confirmar conversa" }).click();
    await expect(page.getByText("Conversa confirmada. Volte ao WhatsApp.")).toBeVisible();
    await expect(code).toHaveValue("");
    await testInfo.attach("s3-identity-desktop", {
      body: await page.screenshot(),
      contentType: "image/png",
    });

    const requests = (await harnessRequests(request)).filter(
      (entry) => entry.method === "POST" && entry.path === "/agent/identity-confirmations",
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.query).toBe("");
    expect(requests[0]?.body).toEqual({ challenge: "[redacted]" });
    expect(page.url()).not.toContain("7c9e68c2");
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain("7c9e68c2");

    await page.reload();
    await expect(page.getByLabel("Código recebido no WhatsApp")).toHaveValue("");
    await expect(page.getByRole("button", { name: "Confirmar conversa" })).toBeDisabled();
    await page.setViewportSize({ width: 390, height: 844 });
    const confirmation = page.getByRole("heading", { name: "Confirmar conversa do WhatsApp" }).locator("..");
    await expect.poll(async () => page.locator(".sidebar").evaluate(
      (sidebar) => sidebar.getBoundingClientRect().right,
    )).toBeLessThanOrEqual(1);
    await confirmation.scrollIntoViewIfNeeded();
    await expect.poll(async () => confirmation.evaluate((form) => {
      const rect = form.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= window.innerWidth &&
        rect.top >= 0 && rect.bottom <= window.innerHeight;
    })).toBe(true);
    await expect.poll(async () => page.evaluate(
      () => document.scrollingElement!.scrollWidth <= window.innerWidth,
    )).toBe(true);
    await page.getByLabel("Código recebido no WhatsApp").fill("codigo-sintetico");
    await page.getByLabel("Código recebido no WhatsApp").press("Tab");
    await expect(page.getByRole("button", { name: "Confirmar conversa" })).toBeFocused();
    await testInfo.attach("s3-identity-mobile", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    expectCleanBrowser(safety);
  });

  test("cadastro da igreja salva e reabre no desktop e no mobile por teclado", async ({
    page,
    request,
  }) => {
    await resetHarness(request, {performance:true});
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);
    await page.getByRole("link", { name: "Admin", exact: true }).click();
    await expect(page).toHaveURL(/\/gestao/);
    const cadastroItem = page.getByRole("link", { name: "Cadastro da igreja", exact: true });
    await expect(cadastroItem).toBeVisible();
    await cadastroItem.click();

    const endereco = page.getByLabel("Endereço institucional");
    await expect(endereco).toBeEnabled();
    await endereco.fill("Rua Exemplo, 100");
    await endereco.press("Tab");
    await expect(page.getByLabel("Horários dos cultos")).toBeFocused();
    await page.getByLabel("Horários dos cultos").fill("Domingo, 19h");
    await page.getByRole("button", { name: "Salvar cadastro" }).click();
    await expect(page.getByText("Cadastro salvo.")).toBeVisible();

    const requests = await harnessRequests(request);
    const saves = requests.filter((entry) => entry.method === "PUT" && entry.path === "/igreja/cadastro");
    expect(saves).toHaveLength(1);
    expect(saves[0]?.body).toEqual({
      enderecoInstitucional: "Rua Exemplo, 100",
      horariosCulto: "Domingo, 19h",
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(page.getByLabel("Endereço institucional")).toHaveValue("Rua Exemplo, 100");
    await expect(page.getByRole("button", { name: "Salvar cadastro" })).toBeVisible();
    await page.getByLabel("Endereço institucional").focus();
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("Horários dos cultos")).toBeFocused();
    await page.getByLabel("Endereço institucional").fill("");
    await page.getByLabel("Horários dos cultos").fill("");
    await page.getByRole("button", { name: "Salvar cadastro" }).click();
    await expect(page.getByText("Cadastro salvo.")).toBeVisible();
    const cleared = (await harnessRequests(request)).filter(
      (entry) => entry.method === "PUT" && entry.path === "/igreja/cadastro",
    );
    expect(cleared.at(-1)?.body).toEqual({
      enderecoInstitucional: null,
      horariosCulto: null,
    });

    expectCleanBrowser(safety);
    let unsupportedCapabilityRequests = 0;
    await page.route("**/igreja/cadastro/capabilities", (route) => {
      unsupportedCapabilityRequests += 1;
      return route.fulfill({ status: 404 });
    });
    await page.reload();
    await expect(page.getByLabel("Endereço institucional da igreja")).toBeEnabled();
    await expect(page.getByLabel("Endereço institucional", { exact: true })).toHaveCount(0);
    expect(unsupportedCapabilityRequests).toBe(1);
    expect(safety.externalRequests).toEqual([]);
    expect(safety.pageErrors).toEqual([]);
    expect(safety.consoleErrors).toHaveLength(1);
    expect(safety.consoleErrors[0]).toContain("404");
    expect((await harnessRequests(request)).filter((entry) => entry.method === "PUT" && entry.path === "/igreja/cadastro")).toHaveLength(2);
    await page.unroute("**/igreja/cadastro/capabilities");
    await page.goto("/gestao#agente", { waitUntil: "domcontentloaded" });
    await expect(page.getByText("Credencial ativa")).toBeVisible();
    await expect(page.getByText("Informações públicas da igreja")).toHaveCount(0);
    expect(safety.externalRequests).toEqual([]);
    expect(safety.pageErrors).toEqual([]);
    expect(safety.consoleErrors).toHaveLength(1);
    expect(safety.consoleErrors[0]).toContain("404");
  });

  test("servidor sem a rota nova: informações públicas salvam e reabrem no desktop e no mobile por teclado", async ({
    page,
    request,
  }) => {
    await resetHarness(request, {performance:true});
    const safety = await armBrowserSafety(page);
    await page.route("**/igreja/cadastro/capabilities", (route) => route.fulfill({ status: 404 }));
    await loginThroughUi(page);
    await page.goto("/gestao#cadastro-igreja", { waitUntil: "domcontentloaded" });

    const endereco = page.getByLabel("Endereço institucional da igreja");
    await expect(endereco).toBeEnabled();
    await endereco.fill("Rua Exemplo, 100");
    await endereco.press("Tab");
    await expect(page.getByLabel("Horários dos cultos")).toBeFocused();
    await page.getByLabel("Horários dos cultos").fill("Domingo, 19h");
    await page.getByRole("button", { name: "Adicionar célula" }).click();
    await page.getByLabel("Bairro da célula 1").fill("Centro");
    await page.getByLabel("Nome da célula 1").fill("Célula Modelo");
    await page.getByLabel("Dia e horário do encontro 1 (opcional)").fill("terça, 19h");
    await page.getByRole("button", { name: "Salvar informações públicas" }).click();
    await expect(page.getByText("Informações públicas salvas.")).toBeVisible();
    const saves = (await harnessRequests(request)).filter(
      (entry) => entry.method === "PUT" && entry.path === "/agent/public-profile",
    );
    expect(saves).toHaveLength(1);
    expect(saves[0]?.body).toEqual({
      enderecoIgreja: "Rua Exemplo, 100",
      horariosCulto: "Domingo, 19h",
      celulas: [{ bairro: "Centro", nome: "Célula Modelo", encontro: "terça, 19h" }],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(page.getByLabel("Endereço institucional da igreja")).toHaveValue("Rua Exemplo, 100");
    await expect(page.getByLabel("Nome da célula 1")).toHaveValue("Célula Modelo");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.getByRole("button", { name: "Remover célula 1" }).click();
    await page.getByRole("button", { name: "Salvar informações públicas" }).click();
    await expect(page.getByText("Informações públicas salvas.")).toBeVisible();
    const cleared = (await harnessRequests(request)).filter(
      (entry) => entry.method === "PUT" && entry.path === "/agent/public-profile",
    );
    expect(cleared.at(-1)?.body).toMatchObject({ celulas: [] });
    expect((await harnessRequests(request)).filter((entry) => entry.path === "/igreja/cadastro")).toHaveLength(0);
    expect(safety.externalRequests).toEqual([]);
    expect(safety.pageErrors).toEqual([]);
    expect(safety.consoleErrors.every((message) => message.includes("404"))).toBe(true);
  });

  test("conexão WhatsApp gera QR somente no mock local", async ({
    page,
    request,
  }, testInfo) => {
    await resetHarness(request, {performance:true});
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);
    await page.goto("/gestao#whatsapp", { waitUntil: "domcontentloaded" });

    await expect(page.getByText("Número desconectado")).toBeVisible();
    await page.getByRole("button", { name: "Conectar (ler QR code)" }).click();
    await expect(
      page.getByRole("img", {
        name: "QR code de conexão — leia no WhatsApp do número oficial",
      }),
    ).toBeVisible();
    await expect(page.getByText("Conexão iniciada.")).toBeVisible();

    const requests = await harnessRequests(request);
    const connects = requests.filter(
      (entry) => entry.method === "POST" && entry.path === "/whatsapp/connection",
    );
    expect(connects).toHaveLength(1);
    expect(connects[0]?.body).toEqual({ action: "connect" });
    expectCleanBrowser(safety);
    await attachJson(testInfo, "whatsapp-local-evidence", {
      requests: connects,
      browserSafety: safety,
    });
  });
});
