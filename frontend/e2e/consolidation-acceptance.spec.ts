import { expect, test, type Page, type Route } from "@playwright/test";
import {
  API_URL,
  APP_URL,
  armBrowserSafety,
  expectCleanBrowser,
  harnessRequests,
  loginThroughUi,
  resetHarness,
} from "./support/helpers";

const actorId = "00000000-0000-4000-8000-000000000001";
const candidateId = "00000000-0000-4000-8000-000000000088";
const oldHolderId = "00000000-0000-4000-8000-000000000077";
const personId = "00000000-0000-4000-8000-000000000055";
const trackId = "00000000-0000-4000-8000-000000000090";
const invitationId = "00000000-0000-4000-8000-000000000091";

const corsHeaders = {
  "Access-Control-Allow-Origin": APP_URL,
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

async function fulfillJson(route: Route, status: number, body: unknown) {
  await route.fulfill({ status, headers: corsHeaders, json: body });
}

async function handleOptions(route: Route): Promise<boolean> {
  if (route.request().method() === "OPTIONS") {
    await route.fulfill({ status: 204, headers: corsHeaders });
    return true;
  }
  return false;
}

function panelOf(page: Page) {
  return page.getByRole("region", { name: "Aceite da fonovisita" });
}

test("backend publicado (404 em /consolidacao/convites): indisponibilidade em Hoje/Consolidar/ConsolIndividual preservando fila, decisão e avanço", async ({
  page,
  request,
}) => {
  await resetHarness(request);
  const safety = await armBrowserSafety(page);
  let convitesGets = 0;
  let forbiddenCalls = 0;

  await page.route(`${API_URL}/consolidacao/**`, async (route) => {
    if (await handleOptions(route)) return;
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "GET" && path === "/consolidacao/convites") {
      convitesGets += 1;
      await fulfillJson(route, 404, { detail: "Not Found" });
      return;
    }
    if (req.method() === "POST" && path === "/consolidacao/decisao") {
      await fulfillJson(route, 200, {
        status: "created",
        consolidacaoId: trackId,
        etapa: "inicial",
        prazoConexao: null,
        responsavel: actorId,
      });
      return;
    }
    forbiddenCalls += 1;
    await fulfillJson(route, 500, { detail: `Chamada indevida: ${req.method()} ${path}` });
  });

  await page.route((url) => url.origin === API_URL && url.pathname.startsWith("/pipeline"), async (route) => {
    if (await handleOptions(route)) return;
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "GET" && path === "/pipeline") {
      await fulfillJson(route, 200, {
        items: [
          {
            id: personId,
            nome: "Pessoa Consolidar Sintética",
            telefone: "5500000000000",
            email: null,
            genero: null,
            tipo: "visitante",
            etapa: "consolidar",
            subetapa: null,
            acompanhamento: "em_andamento",
            semInteresse: false,
            semInteresseMotivo: null,
            presencasCelula: 0,
            aceitouJesus: true,
            celulaId: "00000000-0000-4000-8000-000000000020",
            liderId: null,
            aptoLider: false,
            liderDeCelula: false,
            arquivada: false,
          },
        ],
        page: 1,
        pageSize: 50,
        total: 1,
      });
      return;
    }
    if (req.method() === "POST" && path === "/pipeline/advance-stage") {
      await fulfillJson(route, 200, {
        status: "advanced",
        consolidacaoId: trackId,
        progresso: 67,
        concluida: false,
        etapasPendentes: ["fonovisita"],
      });
      return;
    }
    if (path === "/pipeline/assign-consolidador") {
      forbiddenCalls += 1;
    }
    await route.continue();
  });

  await page.route((url) => url.origin === API_URL && url.pathname === "/contacts", async (route) => {
    if (await handleOptions(route)) return;
    await fulfillJson(route, 200, {
      items: [
        {
          id: personId,
          nome: "Pessoa Consolidar Sintética",
          telefone: "5500000000000",
          email: null,
          genero: null,
          tipo: "visitante",
          etapa: "consolidar",
          subetapa: null,
          acompanhamento: "em_andamento",
          semInteresse: false,
          semInteresseMotivo: null,
          presencasCelula: 0,
          aceitouJesus: true,
          celulaId: null,
          liderId: null,
          aptoLider: false,
          liderDeCelula: false,
          arquivada: false,
        },
      ],
      page: 1,
      pageSize: 50,
      total: 1,
    });
  });

  await loginThroughUi(page);
  const panel = panelOf(page);
  await expect(panel.getByRole("status")).toContainText("Aceite de fonovisita ainda não disponível");
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(panel.getByText("Nenhuma consolidação disponível para aceite")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: /Aceitar|Recusar|Registrar convite/ })).toHaveCount(0);
  await expect(page.getByText("Acompanhar visitante E2E", { exact: true })).toBeVisible();

  await page.evaluate(() => { window.location.hash = "consolidar"; });
  await expect(page.getByRole("heading", { name: "Cuidado de novos discípulos", exact: true })).toBeVisible();
  await expect(panel.getByRole("status")).toContainText("Aceite de fonovisita ainda não disponível");
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await page.getByRole("button", { name: "Lançar decisão", exact: true }).click();
  const decision = page.getByRole("dialog", { name: "Lançar decisão por Jesus", exact: true });
  await expect(decision).toBeVisible();
  await decision.getByRole("searchbox", { name: "Buscar pessoa", exact: true }).fill("Pessoa");
  await decision.getByRole("button", { name: /^Pessoa Consolidar Sintética/ }).click();
  await decision.getByRole("button", { name: /^Célula E2E/ }).click();
  await decision.getByRole("button", { name: "Lançar decisão", exact: true }).click();
  await expect(decision).toBeHidden();

  await page.evaluate(() => { window.location.hash = "consol-individual"; });
  await expect(page.getByRole("heading", { name: "Consolidação individual", exact: true })).toBeVisible();
  await expect(panel.getByRole("status")).toContainText("Aceite de fonovisita ainda não disponível");
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await page.getByRole("button", { name: "Abrir trilha de Pessoa Consolidar Sintética", exact: true }).click();
  const trackDialog = page.getByRole("dialog", { name: "Trilha de consolidação", exact: true });
  await expect(trackDialog).toBeVisible();
  const confirmBtn = trackDialog.getByRole("button", { name: "Confirmar: Fonovisita", exact: true });
  await expect(confirmBtn).toBeEnabled();
  await confirmBtn.click();
  await expect(trackDialog.getByRole("button", { name: "Concluir consolidação", exact: true })).toBeEnabled();

  expect(convitesGets).toBeGreaterThanOrEqual(3);
  expect(forbiddenCalls).toBe(0);

  const recorded = await harnessRequests(request);
  expect(recorded.filter((entry) => entry.path === "/pipeline/assign-consolidador")).toHaveLength(0);
  expect(recorded.filter((entry) => entry.path === "/consolidacao/atribuicoes")).toHaveLength(0);

  expect(safety.externalRequests).toEqual([]);
  expect(safety.pageErrors).toEqual([]);
  expect(safety.consoleErrors.length).toBe(convitesGets);
  for (const err of safety.consoleErrors) expect(err).toContain("404");
});

test("contrato futuro: coordenação convida sem alterar responsável e aceite persiste após reload", async ({
  page,
  request,
}) => {
  await resetHarness(request);
  const safety = await armBrowserSafety(page);
  let invitation: Record<string, unknown> | null = null;
  let effectiveHolder: string | null = oldHolderId;
  let legacyCalls = 0;

  await page.route(`${API_URL}/team/lookup*`, async (route) => {
    if (await handleOptions(route)) return;
    await fulfillJson(route, 200, {
      items: [
        {
          usuarioId: actorId,
          nome: "Admin E2E",
          email: "",
          status: "ativo",
          papeis: ["admin", "pastor"],
          pessoaId: "person-admin",
          tiposFila: ["fonovisita", "conectar_celula"],
        },
        {
          usuarioId: oldHolderId,
          nome: "Responsável Anterior",
          email: "",
          status: "ativo",
          papeis: ["lider_consol"],
          pessoaId: "person-old",
          tiposFila: ["fonovisita", "conectar_celula"],
        },
      ],
      page: 1,
      pageSize: 200,
      total: 2,
    });
  });

  await page.route(`${API_URL}/pipeline/assign-consolidador`, async (route) => {
    legacyCalls += 1;
    await fulfillJson(route, 500, { detail: "Endpoint legado não deve ser chamado pelo painel." });
  });

  await page.route(`${API_URL}/consolidacao/**`, async (route) => {
    if (await handleOptions(route)) return;
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "GET" && path === "/consolidacao/convites") {
      await fulfillJson(route, 200, {
        items: [
          {
            id: trackId,
            pessoaId: personId,
            pessoaNome: "Pessoa fictícia do convite",
            responsavelId: effectiveHolder,
            prazoConexao: null,
            etapasConfirmadas: [],
            tiposNecessarios: ["fonovisita"],
            convite: invitation,
          },
        ],
        nextCursor: null,
      });
      return;
    }
    if (req.method() === "POST" && path === `/consolidacao/${trackId}/convites`) {
      expect(req.postDataJSON()).toEqual({ responsavelId: actorId });
      invitation = {
        id: invitationId,
        consolidacaoId: trackId,
        responsavelId: actorId,
        status: "atribuida",
        prazoAceite: "2099-10-18T18:00:00Z",
        autoatribuicao: false,
      };
      await fulfillJson(route, 200, invitation);
      return;
    }
    if (req.method() === "POST" && path === `/consolidacao/${trackId}/convites/${invitationId}/resposta`) {
      expect(req.postDataJSON()).toEqual({ aceitar: true });
      effectiveHolder = actorId;
      invitation = {
        ...(invitation ?? {}),
        status: "aceita",
      };
      await fulfillJson(route, 200, invitation);
      return;
    }
    legacyCalls += 1;
    await fulfillJson(route, 404, { detail: "Caminho inesperado" });
  });

  await loginThroughUi(page);
  const panel = panelOf(page);
  await expect(panel.locator("p", { hasText: /^Responsável Anterior$/ })).toBeVisible();

  await panel.getByLabel("Convidar responsável para Pessoa fictícia do convite").selectOption(actorId);
  await panel.getByRole("button", { name: "Registrar convite no painel" }).click();
  await expect(panel.getByRole("status")).toContainText("Convite registrado por 24 horas");
  await expect(panel.locator("p", { hasText: /^Responsável Anterior$/ })).toBeVisible();

  await panel.getByRole("button", { name: "Aceitar fonovisita de Pessoa fictícia do convite" }).click();
  await expect(panel.getByRole("status")).toContainText("Convite aceito. Você é o responsável efetivo.");
  await expect(panel.getByRole("button", { name: /Aceitar fonovisita/ })).toHaveCount(0);

  await page.reload();
  await expect(panel.getByText("Você", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: /Aceitar fonovisita/ })).toHaveCount(0);
  expect(legacyCalls).toBe(0);
  expectCleanBrowser(safety);
});

test("contrato futuro: recusa, expiração e convite obsoleto preservam responsável e não afirmam promoção", async ({
  page,
  request,
}) => {
  await resetHarness(request);
  const safety = await armBrowserSafety(page);
  let currentStatus: "atribuida" | "recusada" | "expirada" | "obsoleta" = "atribuida";
  let nextResponseStatus: "recusada" | "expirada" | "obsoleta" = "recusada";

  await page.route(`${API_URL}/consolidacao/**`, async (route) => {
    if (await handleOptions(route)) return;
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "GET" && path === "/consolidacao/convites") {
      await fulfillJson(route, 200, {
        items: [
          {
            id: trackId,
            pessoaId: personId,
            pessoaNome: "Pessoa fictícia terminal",
            responsavelId: oldHolderId,
            prazoConexao: null,
            etapasConfirmadas: [],
            tiposNecessarios: ["fonovisita"],
            convite: {
              id: invitationId,
              consolidacaoId: trackId,
              responsavelId: actorId,
              status: currentStatus,
              prazoAceite: "2099-10-18T18:00:00Z",
              autoatribuicao: false,
            },
          },
        ],
        nextCursor: null,
      });
      return;
    }
    if (req.method() === "POST" && path === `/consolidacao/${trackId}/convites/${invitationId}/resposta`) {
      currentStatus = nextResponseStatus;
      await fulfillJson(route, 200, {
        id: invitationId,
        consolidacaoId: trackId,
        responsavelId: actorId,
        status: nextResponseStatus,
        prazoAceite: "2099-10-18T18:00:00Z",
        autoatribuicao: false,
      });
      return;
    }
    await fulfillJson(route, 404, { detail: "Caminho inesperado" });
  });

  await loginThroughUi(page);
  const panel = panelOf(page);

  // Recusa
  await panel.getByRole("button", { name: "Recusar convite" }).click();
  await expect(panel.getByRole("status")).toContainText("Convite recusado");
  await expect(panel.getByText("Responsável atual", { exact: true })).toBeVisible();

  // Expiração após clique em aceitar
  currentStatus = "atribuida";
  nextResponseStatus = "expirada";
  await panel.getByRole("button", { name: "Atualizar convites" }).click();
  await panel.getByRole("button", { name: "Aceitar fonovisita de Pessoa fictícia terminal" }).click();
  await expect(panel.getByRole("status")).toContainText("O prazo de aceite expirou");
  await expect(panel.getByRole("status")).not.toContainText("Convite aceito");

  // Obsoleto por atribuição direta posterior após clique em aceitar
  currentStatus = "atribuida";
  nextResponseStatus = "obsoleta";
  await panel.getByRole("button", { name: "Atualizar convites" }).click();
  await panel.getByRole("button", { name: "Aceitar fonovisita de Pessoa fictícia terminal" }).click();
  await expect(panel.getByRole("status")).toContainText("obsoleto");
  await expect(panel.getByRole("status")).toContainText("Nenhuma promoção foi realizada");
  await expect(panel.getByRole("status")).not.toContainText("Convite aceito");
  await expect(panel.getByText("Obsoleto — sem promoção", { exact: false })).toBeVisible();
  expectCleanBrowser(safety);
});

test("falhas reais (403 e 500) em /consolidacao/convites não são mascaradas como indisponível", async ({
  page,
  request,
}) => {
  await resetHarness(request);
  const safety = await armBrowserSafety(page);
  let mode: 403 | 500 = 403;

  await page.route(`${API_URL}/consolidacao/convites*`, async (route) => {
    if (await handleOptions(route)) return;
    await fulfillJson(route, mode, {
      detail: mode === 403 ? "Acesso negado sintético." : "Erro interno sintético.",
    });
  });

  await loginThroughUi(page);
  const panel = panelOf(page);
  await expect(panel.getByRole("alert")).toContainText("Acesso negado sintético.");
  await expect(panel.getByText("Aceite de fonovisita ainda não disponível")).toHaveCount(0);

  mode = 500;
  await panel.getByRole("button", { name: "Atualizar convites" }).click();
  await expect(panel.getByRole("alert")).toContainText("Erro interno sintético.");
  await expect(panel.getByText("Aceite de fonovisita ainda não disponível")).toHaveCount(0);

  expect(safety.externalRequests).toEqual([]);
  expect(safety.pageErrors).toEqual([]);
  expect(safety.consoleErrors.some((msg) => msg.includes("403"))).toBe(true);
  expect(safety.consoleErrors.some((msg) => msg.includes("500"))).toBe(true);
});
