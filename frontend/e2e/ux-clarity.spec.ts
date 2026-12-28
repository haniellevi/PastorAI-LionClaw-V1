import { expect, test } from "@playwright/test";

import {
  API_URL,
  APP_URL,
  LOCAL_TOKEN,
  armBrowserSafety,
  attachJson,
  expectCleanBrowser,
  loginThroughUi,
  resetHarness,
} from "./support/helpers";

test.beforeEach(async ({ request }) => {
  await resetHarness(request);
  const fixture = await request.post(`${API_URL}/__e2e/ux-inbox`);
  expect(fixture.ok()).toBeTruthy();
});

test("Hoje apresenta ação principal e permite descobrir as demais por teclado", async ({ page }, testInfo) => {
  const safety = await armBrowserSafety(page);
  await loginThroughUi(page);

  const item = page.locator(".dh-item").first();
  await expect(item.getByRole("button", { name: /Conectar à célula/ })).toBeVisible();
  await expect(item.getByRole("button", { name: /Atribuir responsável/ })).toBeHidden();
  const more = item.locator("summary");
  await page.keyboard.press("Tab");
  await more.focus();
  await page.screenshot({ path: testInfo.outputPath("hoje-foco-teclado.png"), fullPage: true });
  await page.keyboard.press("Enter");
  await expect(item.getByRole("button", { name: /Atribuir responsável/ })).toBeVisible();
  await item.getByRole("button", { name: /Atribuir responsável/ }).click();
  await expect(page.getByRole("dialog", { name: "Atribuir responsável" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(item.getByRole("button", { name: /Atribuir responsável/ })).toBeFocused();
  await item.getByRole("button", { name: /Registrar anotação interna/ }).click();
  await expect(page.getByRole("dialog", { name: "Anotação interna" })).toBeVisible();
  await expect(page.getByLabel("Anotação", { exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(item.getByRole("button", { name: /Registrar anotação interna/ })).toBeFocused();

  await expect(page.locator(".dh-support-more")).not.toHaveAttribute("open");
  await page.locator(".dh-support-more > summary").click();
  await expect(page.getByRole("heading", { name: "Pendências por responsável" })).toBeVisible();
  const conversations = page.getByRole("link", { name: "Abrir conversas" });
  await conversations.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Conversas", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Assumir atendimento", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Ver pessoa", exact: true })).toBeVisible();
  expectCleanBrowser(safety);
});

for (const action of ["Assumir", "Atribuir responsável"]) {
  test(`Hoje recupera foco após conflito de ${action} que realoca a linha`, async ({ page }) => {
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);
    const item = page.locator(".dh-item").first();
    await item.locator("summary").focus();
    await page.keyboard.press("Enter");
    const opener = item.getByRole("button", { name: new RegExp(`^${action}:`) });
    let releaseResponse!: () => void;
    const responseGate = new Promise<void>((resolve) => { releaseResponse = resolve; });
    await page.route(`${API_URL}/work-queue/*/action`, async (route) => {
      await responseGate;
      await route.fulfill({
        status: 409,
        json: { detail: { status: "assumido", responsavelId: "00000000-0000-4000-8000-000000000099" } },
        headers: { "access-control-allow-origin": "*" },
      });
    });
    await opener.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Atribuir responsável" });
    if (action === "Atribuir responsável") {
      await expect(dialog).toBeVisible();
      await dialog.locator(".dh-picker-row").first().click();
      await dialog.getByRole("button", { name: "Fechar" }).focus();
      await expect(dialog.locator(".dh-picker-row").first()).toBeDisabled();
    } else {
      await expect(opener).toBeDisabled();
    }
    releaseResponse();
    await expect(page.getByRole("list", { name: "Responsável não identificado" }).getByRole("listitem")).toHaveCount(1);
    await expect(page.locator(".dh-item")).toHaveCount(1);
    await expect(item.getByRole("alert")).toContainText("Já tratado por outro usuário");
    if (action === "Atribuir responsável") {
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Fechar" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    }
    await expect(page.locator("#dashboard-queue-title")).toBeFocused();
    // A resposta 409 é proposital; nenhum erro inesperado ou origem externa.
    expect(safety.consoleErrors.every((error) => error.includes("409"))).toBeTruthy();
    expect(safety.pageErrors).toEqual([]);
    expect(safety.externalRequests).toEqual([]);
  });
}

test("no celular o atendimento preserva busca e rascunho ao voltar à lista", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const safety = await armBrowserSafety(page);
  await loginThroughUi(page);
  await page.getByRole("link", { name: "Abrir conversas" }).click();
  await page.getByRole("searchbox", { name: "Buscar conversa" }).fill("Contato B");
  await page.locator(".conv").filter({ has: page.getByText("Contato B", { exact: true }) }).click();
  await expect(page.getByText("Responsável: você", { exact: true })).toBeVisible();
  const composer = page.locator('.thread-foot input[type="text"]');
  await composer.fill("Rascunho sintético preservado");
  await page.getByRole("button", { name: "Ver pessoa", exact: true }).click();
  await expect(page.locator(".conv-panel")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(composer).toHaveValue("Rascunho sintético preservado");
  await page.getByRole("button", { name: "Voltar para a lista de conversas" }).click();
  await expect(page.getByRole("searchbox", { name: "Buscar conversa" })).toHaveValue("Contato B");
  await page.locator(".conv").filter({ has: page.getByText("Contato B", { exact: true }) }).click();
  await expect(composer).toHaveValue("Rascunho sintético preservado");
  expectCleanBrowser(safety);
});

test("contraste renderizado e composição não perdem controles nas quatro larguras", async ({ page }, testInfo) => {
  const safety = await armBrowserSafety(page);
  await loginThroughUi(page);
  const measurements = [];
  for (const width of [390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/#dashboard");
    await expect(page.locator(".dh-item").first()).toBeVisible();
    const contrast = await page.locator(".dh-item-meta").first().evaluate((el) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext("2d")!;
      const luminance = (color: string) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        const rgb = ctx.getImageData(0, 0, 1, 1).data;
        const channel = (index: number) => {
          const s = rgb[index]! / 255;
          return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        };
        return channel(0) * 0.2126 + channel(1) * 0.7152 + channel(2) * 0.0722;
      };
      const fg = getComputedStyle(el).color;
      const bg = getComputedStyle(el.closest(".dh-workboard")!).backgroundColor;
      const ratio = (first: string, second: string) => {
        const a = luminance(first);
        const b = luminance(second);
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      };
      const root = getComputedStyle(document.documentElement);
      const lead = document.querySelector<HTMLElement>(".dh-lead")!;
      const hero = document.querySelector<HTMLElement>(".dh-hero")!;
      const selected = document.querySelector<HTMLElement>(".sidebar .nav-item.active");
      return {
        fg, bg, ratio: ratio(fg, bg), fontSize: getComputedStyle(el).fontSize,
        actionRatio: ratio(root.getPropertyValue("--text-on-action"), root.getPropertyValue("--action-primary")),
        focusRatio: ratio(root.getPropertyValue("--focus-ring"), bg),
        heroLeadRatio: ratio(getComputedStyle(lead).color, getComputedStyle(hero).backgroundColor),
        selectedNavRatio: selected ? ratio(getComputedStyle(selected).color, getComputedStyle(selected).backgroundColor) : null,
        heroHeight: hero.getBoundingClientRect().height,
        heroTitleSize: getComputedStyle(hero.querySelector(".dh-title")!).fontSize,
      };
    });
    expect(contrast.ratio).toBeGreaterThanOrEqual(4.5);
    expect(contrast.actionRatio).toBeGreaterThanOrEqual(4.5);
    expect(contrast.focusRatio).toBeGreaterThanOrEqual(3);
    expect(contrast.heroLeadRatio).toBeGreaterThanOrEqual(4.5);
    if (contrast.selectedNavRatio !== null) expect(contrast.selectedNavRatio).toBeGreaterThanOrEqual(4.5);
    expect(contrast.fontSize).toBe("14px");
    expect(contrast.heroTitleSize).toBe(width <= 860 ? "28px" : "32px");
    if (width >= 1024) expect(contrast.heroHeight).toBeLessThanOrEqual(160);
    const activeFilter = page.locator(".dh-filter-btn.active").first();
    await activeFilter.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(activeFilter).toBeFocused();
    const outline = await activeFilter.evaluate((el) => ({
      width: getComputedStyle(el).outlineWidth,
      style: getComputedStyle(el).outlineStyle,
      keyboardVisible: el.matches(":focus-visible"),
    }));
    expect(outline).toEqual({ width: "2px", style: "solid", keyboardVisible: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
    await page.screenshot({ path: testInfo.outputPath(`hoje-${width}.png`), fullPage: true });
    await page.getByRole("link", { name: "Abrir conversas" }).click();
    await expect(page.getByRole("searchbox", { name: "Buscar conversa" })).toBeVisible();
    if (width < 860) await page.locator(".conv").first().click();
    const person = page.getByRole("button", { name: "Ver pessoa", exact: true });
    await expect(person).toBeVisible();
    const bounds = await person.boundingBox();
    expect(bounds!.width).toBeGreaterThanOrEqual(44);
    expect(bounds!.height).toBeGreaterThanOrEqual(44);
    const placeholder = await page.locator('.thread-foot input[type="text"]').evaluate((el) => {
      const input = el as HTMLInputElement;
      const style = getComputedStyle(input);
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      return {
        text: ctx.measureText(input.placeholder).width,
        available: input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      };
    });
    expect(placeholder.text).toBeLessThanOrEqual(placeholder.available);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
    await page.screenshot({ path: testInfo.outputPath(`conversas-${width}.png`), fullPage: true });
    measurements.push({ width, contrast });
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.locator(".thread-head")).toBeVisible();
  const reducedTransition = await page.locator(".conv").first().evaluate((el) =>
    getComputedStyle(el).transitionDuration.split(",").map((duration) => parseFloat(duration)),
  );
  expect(Math.max(...reducedTransition)).toBeLessThanOrEqual(0.001);
  await attachJson(testInfo, "rendered-contrast", measurements);
  expectCleanBrowser(safety);
});

/** Hoje do líder com relatório atrasado: o atalho cabe no cartão e não espreme a saudação. */
for (const width of [360, 390, 768, 900, 1024, 1101, 1160, 1200, 1280, 1440]) {
  test(`Hoje do líder com relatório pendente cabe inteiro em ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const safety = await armBrowserSafety(page);
    const responder = (corpo: unknown) => (route: import("@playwright/test").Route) => {
      const preflight = route.request().method() === "OPTIONS";
      return route.fulfill({
        status: preflight ? 204 : 200,
        headers: { "Access-Control-Allow-Origin": APP_URL, "Access-Control-Allow-Headers": "Authorization, Content-Type" },
        contentType: "application/json",
        body: preflight ? undefined : JSON.stringify(corpo),
      });
    };
    const lider = {
      appUserId: "lider-ficticio", churchId: "igreja-ficticia", nome: "Maximiliano Líder Fictício", chatNome: null,
      email: "lider@example.invalid", roles: ["lider_celula"], isOwner: false, igrejaNome: "Igreja Modelo", igrejaLogoUrl: null,
    };
    await page.route(`${API_URL}/auth/me`, responder(lider));
    await page.route(`${API_URL}/auth/bootstrap`, responder({
      user: lider, permissions: { matriz: { lider_celula: ["dashboard", "minha-celula", "inbox"] } },
    }));
    await page.route(`${API_URL}/dashboard/today-reports*`, responder({
      items: [], total: 15, pendentes: 12, atrasados: 12, sem_horario: 3,
    }));
    await page.addInitScript((token) => { localStorage.setItem("pastorai:token", token); }, LOCAL_TOKEN);
    await page.goto("/#dashboard");

    const atalho = page.locator(".dh-hero-actions a[href='#minha-celula']");
    await expect(atalho).toHaveText("15 relatórios pendentes");
    await expect(page.locator(".dh-lead")).toContainText("15 relatórios da célula, 12 em atraso.");
    await expect(page.locator(".dh-hero .sk-line")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`hoje-lider-${width}.png`) });
    const medidas = await atalho.evaluate((botao) => {
      const caixa = (alvo: Element | Range) => {
        const { left, right, top, bottom } = alvo.getBoundingClientRect();
        return { left, right, top, bottom };
      };
      const texto = (alvo: Element) => {
        const trecho = document.createRange();
        trecho.selectNodeContents(alvo);
        return trecho;
      };
      const cartao = botao.closest(".dh-hero")!;
      const saudacao = texto(cartao.querySelector(".dh-title")!);
      return {
        rotulo: caixa(texto(botao.querySelector("span")!)), botao: caixa(botao), cartao: caixa(cartao),
        saudacao: caixa(saudacao), acoes: caixa(cartao.querySelector(".dh-hero-actions")!),
        linhasDaSaudacao: new Set([...saudacao.getClientRects()].map((linha) => Math.round(linha.top))).size,
        rolagem: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    const { rotulo, botao, cartao, saudacao, acoes } = medidas;
    // O rótulo respira dentro do botão, e o botão fica dentro do cartão.
    expect(rotulo.left - botao.left).toBeGreaterThanOrEqual(8);
    expect(botao.right - rotulo.right).toBeGreaterThanOrEqual(8);
    expect(botao.left).toBeGreaterThanOrEqual(cartao.left);
    expect(botao.right).toBeLessThanOrEqual(cartao.right);
    expect(medidas.rolagem).toBeLessThanOrEqual(0);
    // A saudação não vira uma coluna de palavras nem entra embaixo dos botões.
    expect(medidas.linhasDaSaudacao).toBeLessThanOrEqual(2);
    expect(saudacao.right <= acoes.left || saudacao.bottom <= acoes.top).toBeTruthy();
    expect(safety.externalRequests).toEqual([]);
    expect(safety.pageErrors).toEqual([]);
  });
}
