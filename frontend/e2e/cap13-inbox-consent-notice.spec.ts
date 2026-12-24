import { expect, test, type Route } from "@playwright/test";

import {
  API_URL,
  APP_URL,
  armBrowserSafety,
  loginThroughUi,
  resetHarness,
} from "./support/helpers";

const cors = {
  "Access-Control-Allow-Origin": APP_URL,
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

async function json(route: Route, status: number, body: unknown) {
  await route.fulfill({
    status,
    headers: cors,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

test.beforeEach(async ({ request }) => {
  await resetHarness(request);
  expect((await request.post(`${API_URL}/__e2e/ux-inbox`)).ok()).toBeTruthy();
});

test("CAP-13: exibe aviso apenas quando envioBloqueado=true e 409 preserva texto e anexo", async ({
  page,
}) => {
  const safety = await armBrowserSafety(page);
  const selfId = "00000000-0000-4000-8000-000000000001";
  let text409Calls = 0;
  let media409Calls = 0;
  let media502Calls = 0;

  await page.route(`${API_URL}/conversations**`, async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const method = route.request().method();

    if (method === "OPTIONS") {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }

    if (method === "GET" && pathname === "/conversations") {
      await json(route, 200, {
        items: [
          {
            id: "cap13-allowed",
            telefone: "5500000000101",
            pessoaId: "p-allowed",
            nome: "Contato Liberado Fictício",
            estado: "humano",
            ultimaMensagem: "Bom dia",
            naoLidas: 0,
            assumidoPor: selfId,
            assumidoPorNome: "Admin E2E",
            assumidoEm: null,
            esperaDesde: null,
            atualizadoEm: "2026-10-26T12:00:00Z",
            tipo: "contato",
            semInteresse: false,
            envioBloqueado: false,
          },
          {
            id: "cap13-blocked",
            telefone: "5500000000102",
            pessoaId: "p-blocked",
            nome: "Contato Bloqueado Fictício",
            estado: "humano",
            ultimaMensagem: "Última mensagem original",
            naoLidas: 0,
            assumidoPor: selfId,
            assumidoPorNome: "Admin E2E",
            assumidoEm: null,
            esperaDesde: null,
            atualizadoEm: "2026-10-26T12:01:00Z",
            tipo: "contato",
            semInteresse: false,
            envioBloqueado: true,
          },
          {
            id: "cap13-legacy",
            telefone: "5500000000103",
            pessoaId: null,
            nome: "Contato Legado Fictício",
            estado: "humano",
            ultimaMensagem: "Sem indicador",
            naoLidas: 0,
            assumidoPor: selfId,
            assumidoPorNome: "Admin E2E",
            assumidoEm: null,
            esperaDesde: null,
            atualizadoEm: "2026-10-26T12:02:00Z",
            tipo: null,
            semInteresse: false,
          },
        ],
        page: 1,
        pageSize: 100,
        total: 3,
      });
      return;
    }

    if (method === "GET" && pathname.endsWith("/photo")) {
      await json(route, 200, { url: null });
      return;
    }

    if (method === "GET" && pathname.endsWith("/messages")) {
      await json(route, 200, {
        items: [
          {
            id: `${pathname}-m1`,
            direcao: "in",
            autor: "contato",
            autorNome: null,
            tipo: "texto",
            texto: "Mensagem inicial fictícia",
            mediaUrl: null,
            mediaMime: null,
            mediaNome: null,
            criadoEm: "2026-10-26T12:00:00Z",
          },
        ],
        page: 1,
        pageSize: 200,
        total: 1,
      });
      return;
    }

    if (method === "POST" && pathname === "/conversations/cap13-allowed/messages") {
      const body = route.request().postDataJSON() as { texto: string };
      expect(body.texto).toBe("Resposta sintética autorizada");
      await json(route, 200, { status: "synthetic-ok" });
      return;
    }

    if (method === "POST" && pathname === "/conversations/cap13-allowed/messages/media") {
      media502Calls += 1;
      await json(route, 502, { detail: "Falha transitória após envio." });
      return;
    }

    if (method === "POST" && pathname === "/conversations/cap13-blocked/messages") {
      text409Calls += 1;
      await json(route, 409, { detail: "Consentimento para envio não confirmado." });
      return;
    }

    if (method === "POST" && pathname === "/conversations/cap13-blocked/messages/media") {
      media409Calls += 1;
      await json(route, 409, {
        detail: "Este contato pediu para não receber mensagens. Envio bloqueado.",
      });
      return;
    }

    await route.fallback();
  });

  await loginThroughUi(page);
  await page.goto("/#inbox");

  // 1. envioBloqueado === false: sem aviso preventivo e envia normalmente
  await expect(page.getByRole("heading", { name: "Contato Liberado Fictício", exact: true })).toBeVisible();
  await expect(page.locator(".ib-banners")).not.toContainText("Envio manual bloqueado");
  const composer = page.getByRole("textbox", { name: "Resposta ao contato" });
  await composer.fill("Resposta sintética autorizada");
  await page.getByRole("button", { name: "Enviar mensagem", exact: true }).click();
  await expect(page.locator(".ds-toast--ok")).toContainText("Resposta enviada pelo número oficial.");
  await expect(composer).toHaveValue("");

  // 1b. Falha 5xx no envio de mídia avisa para verificar a conversa antes de tentar novamente
  await page.locator('.thread-foot input[type="file"]').setInputFiles({
    name: "anexo-502.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Conteúdo sintético 502"),
  });
  await expect(page.locator(".attach-name")).toHaveText("anexo-502.txt");
  await page.getByRole("button", { name: "Enviar mensagem", exact: true }).click();
  await expect(page.locator(".ds-toast--err")).toContainText("Não foi possível confirmar o envio da mídia.");
  await expect(page.locator(".ds-toast--err")).toContainText("Seu anexo foi preservado.");
  await expect(page.locator(".ds-toast--err")).toContainText("Verifique a conversa antes de tentar novamente.");
  await expect(page.locator(".attach-name")).toHaveText("anexo-502.txt");
  expect(media502Calls).toBe(1);

  // 2. envioBloqueado === undefined (backend legado): não inventa aviso
  await page.locator(".conv").filter({ hasText: "Contato Legado Fictício" }).click();
  await expect(page.getByRole("heading", { name: "Contato Legado Fictício", exact: true })).toBeVisible();
  await expect(page.locator(".ib-banners")).not.toContainText("Envio manual bloqueado");

  // 3. envioBloqueado === true: exibe banner warning acessível e 409 preserva texto + anexo
  await page.locator(".conv").filter({ hasText: "Contato Bloqueado Fictício" }).click();
  await expect(page.getByRole("heading", { name: "Contato Bloqueado Fictício", exact: true })).toBeVisible();
  const warnings = page.locator('.ib-banners .ds-banner--warning[role="status"]');
  const warningBanner = warnings.filter({ hasText: "Envio manual bloqueado" });
  await expect(warningBanner).toBeVisible();
  await expect(warnings.filter({ hasText: "O envio pelo painel está fechado para quem não é da equipe." })).toBeVisible();

  // Tentativa de envio de texto com 409
  await composer.fill("Rascunho preservado após 409");
  await page.getByRole("button", { name: "Enviar mensagem", exact: true }).click();
  await expect(page.locator(".ds-toast--err")).toContainText("Consentimento para envio não confirmado.");
  await expect(page.locator(".ds-toast--err")).toContainText("Seu texto foi preservado.");
  await expect(composer).toHaveValue("Rascunho preservado após 409");
  await expect(
    page.locator(".conv").filter({ hasText: "Contato Bloqueado Fictício" }).locator(".snippet"),
  ).toHaveText("Última mensagem original");
  expect(text409Calls).toBe(1);

  // Tentativa de envio de mídia + legenda com 409
  await page.locator('.thread-foot input[type="file"]').setInputFiles({
    name: "termo-sintetico.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Conteúdo sintético sem PII"),
  });
  await expect(page.locator(".attach-name")).toHaveText("termo-sintetico.txt");
  await page.getByRole("button", { name: "Enviar mensagem", exact: true }).click();
  await expect(page.locator(".ds-toast--err")).toContainText(
    "Este contato pediu para não receber mensagens. Envio bloqueado.",
  );
  await expect(page.locator(".ds-toast--err")).toContainText("Seu texto e anexo foram preservados.");
  await expect(page.locator(".attach-name")).toHaveText("termo-sintetico.txt");
  await expect(composer).toHaveValue("Rascunho preservado após 409");
  expect(media409Calls).toBe(1);

  // Zero overflow em viewport móvel com banner de bloqueio visível
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );

  expect(safety.externalRequests).toEqual([]);
  expect(safety.pageErrors).toEqual([]);
  expect(
    safety.consoleErrors.filter((message) => !/status of (?:409|502)/.test(message)),
  ).toEqual([]);
});
