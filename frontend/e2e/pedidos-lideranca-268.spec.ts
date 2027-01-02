import { expect, test, type Page, type Route } from "@playwright/test";
import type { MeResult } from "../src/lib/api";
import { API_URL, APP_URL, armBrowserSafety, expectCleanBrowser, loginThroughUi, resetHarness } from "./support/helpers";

const base = "/enviar/pedidos-lideranca";
const unavailable = "Pedidos de liderança indisponíveis no momento.";
const reason = "Converse com a equipe antes de abrir a célula.";
const cell = { id: "celula-parque", nome: "Célula do Parque", ativo: true };
const ana = { id: "pessoa-ana", nome: "Ana Fictícia" };
const beto = { id: "pessoa-beto", nome: "Beto Fictício" };
const legacy = {
  id: "solicitacao-existente", celula_id: cell.id, celula_nome: cell.nome, solicitante_id: "lider-ficticio",
  tipo: "alterar_dia", status: "aguardando", payload_proposto: { dia_reuniao: "Sábado" },
  created_at: "2026-12-27T12:00:00Z", observacao_central: null,
};

type Role = "pastor" | "lider_celula" | "membro" | "operador" | "lider_consol";
type Mode = "novo" | "anterior" | "sem-rota" | "fechado";
type Request = {
  id: string;
  pessoa_id: string;
  celula_id: string | null;
  celula_nome: string | null;
  candidato: string | null;
  nome: string | null;
  bairro: string | null;
  cobertura: string | null;
  situacao: "aguardando" | "aprovada" | "rejeitada";
  criada_em: string;
  decidida_em: string | null;
  motivo_recusa: string | null;
};

function reply(route: Route, data: unknown, status = 200) {
  return route.fulfill({
    status,
    json: data,
    headers: { "Access-Control-Allow-Origin": APP_URL, "Cache-Control": "no-store" },
  });
}

function fixture(mode: Mode = "novo") {
  return {
    mode,
    requests: [] as Request[],
    reads: [] as { role: Role; path: string; status: number }[],
    writes: [] as { role: Role; path: string; body: unknown }[],
    approvalError: "",
    creationError: "",
    grantEnviar: true,
    historyTransient: false,
    residual: null as "operador" | "lider_consol" | null,
  };
}

async function start(page: Page, data: ReturnType<typeof fixture>, role: () => Role, enabled = true) {
  const safety = await armBrowserSafety(page);
  if (enabled) await page.addInitScript(() => {
    window.__E2E_HIDDEN_FEATURES__ = { pedidoAbrirCelula: false, pedidoNomearLider: false };
  });
  await page.route(`${API_URL}/**`, async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const currentRole = role();
    if (request.method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: {
        "Access-Control-Allow-Origin": APP_URL, "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      } });
    }
    if (path === "/auth/me") {
      return reply(route, {
        appUserId: currentRole === "pastor" ? "central-ficticia" : "lider-ficticio",
        churchId: "igreja-ficticia", email: "pessoa@example.invalid", nome: "Pessoa Fictícia",
        chatNome: "Pessoa Fictícia", roles: currentRole === "lider_celula" && data.residual ? [currentRole, data.residual] : [currentRole], isOwner: false,
        igrejaNome: "Igreja Laboratório", igrejaLogoUrl: null,
      } satisfies MeResult);
    }
    if (path === "/roles/permissions") {
      return reply(route, { matriz: {
        lider_celula: ["dashboard", "minha-celula", ...(data.grantEnviar ? ["enviar"] : [])],
        operador: ["dashboard", "inbox", "ganhar", "celulas"],
        lider_consol: ["dashboard", "inbox", "ganhar", "consolidar", "consol-individual", "capacitacao", "calendario"],
        pastor: ["dashboard", "enviar", "central-celula"],
        membro: ["dashboard", "minha-celula"],
      } });
    }
    if (path === "/cells/me/next-meeting") return reply(route, { meeting: null });
    if (path === "/cells/me/notices") return reply(route, []);
    if (path === "/cells/me/leading") return reply(route, currentRole === "lider_celula" ? [cell] : []);
    if (path === `/cells/${cell.id}/members`) return reply(route, { members: [] });
    if (path === `/cells/${cell.id}/reunioes`) return reply(route, []);
    if (path === `/cells/${cell.id}`) return reply(route, cell);
    if (path === "/multiplicacoes") return reply(route, { pendentes: [], registradas: [] });
    if (path === "/cell-central/health") return reply(route, { cells: [] });
    if (path === "/cell-central/pending-reports") return reply(route, { items: [], page: 1, page_size: 100 });
    if (path === "/cell-requests") {
      const items = currentRole !== "membro" && url.searchParams.get("status") !== "ajuste_solicitado" ? [legacy] : [];
      return reply(route, { items, total: items.length, page: 1, pageSize: 50 });
    }
    if (path === "/contacts/lookup") return reply(route, { items: [ana, beto], total: 2, page: 1, pageSize: 25 });
    if (path === "/cells/lookup") return reply(route, { items: [cell], total: 1, page: 1, pageSize: 25 });

    if (path !== base && !path.startsWith(`${base}/`)) return route.fallback();
    if (request.method() === "GET") {
      const missing = data.mode === "sem-rota" || data.mode === "anterior" && path === `${base}/meus`;
      const unavailableProbe = data.historyTransient && path.endsWith("/meus");
      const status = missing || data.mode === "fechado" ? 404 : unavailableProbe ? 503 : 200;
      data.reads.push({ role: currentRole, path, status });
      if (status === 404) return reply(route, { detail: missing ? "Not Found" : unavailable }, status);
      if (status === 503) return reply(route, { detail: "Falha temporária na consulta." }, status);
      if (path.endsWith("/capacidade")) return reply(route, { solicitar: currentRole === "lider_celula" || currentRole === "pastor", aprovar: currentRole === "pastor" });
      if (path.endsWith("/meus")) {
        const mine = currentRole === "pastor" ? [] : [...data.requests].reverse();
        const pageSize = Number(url.searchParams.get("pageSize"));
        return reply(route, { items: mine.slice(0, pageSize), total: mine.length, page: 1, pageSize });
      }
      return reply(route, data.requests.filter(item => item.situacao === "aguardando").map(
        ({ situacao, criada_em, decidida_em, motivo_recusa, ...pending }) => pending,
      ));
    }

    const body = request.postDataJSON() as { id?: string; pessoa_id?: string; celula_id?: string; nome?: string; bairro?: string; cobertura?: string; motivo?: string } | null;
    data.writes.push({ role: currentRole, path, body });
    if (path === base && currentRole === "lider_celula" && body?.id && body.pessoa_id) {
      if (data.creationError) return reply(route, { detail: data.creationError }, 404);
      data.requests.push({
        id: body.id, pessoa_id: body.pessoa_id,
        candidato: body.pessoa_id === ana.id ? ana.nome : beto.nome,
        celula_id: body.celula_id ?? null, celula_nome: body.celula_id ? cell.nome : null,
        nome: body.nome ?? null, bairro: body.bairro ?? null, cobertura: body.cobertura ?? null,
        situacao: "aguardando", criada_em: "2026-12-28T12:00:00Z", decidida_em: null, motivo_recusa: null,
      });
      return reply(route, { id: body.id, celula_id: null }, 201);
    }
    const [id, action] = path.slice(base.length + 1).split("/");
    const item = data.requests.find(entry => entry.id === id);
    if (item && currentRole === "pastor") {
      if (action === "aprovar" && data.approvalError) return reply(route, { detail: data.approvalError }, 422);
      item.situacao = action === "aprovar" ? "aprovada" : "rejeitada";
      item.decidida_em = "2026-12-28T13:00:00Z";
      item.motivo_recusa = body?.motivo ?? null;
      return reply(route, { id, celula_id: action === "aprovar" ? item.celula_id : null });
    }
    return reply(route, { detail: "Operação sintética inesperada" }, 400);
  });
  await loginThroughUi(page);
  await page.reload();
  return safety;
}

const form = (page: Page) => page.getByRole("form", { name: "Solicitar liderança de célula" });
const history = (page: Page) => page.getByRole("region", { name: "Meus pedidos de liderança", exact: true });
const oldHistory = (page: Page) => page.getByRole("region", { name: "Minhas solicitações", exact: true });
const queue = (page: Page) => page.getByRole("region", { name: "Pedidos de liderança", exact: true });
const oldQueue = (page: Page) => page.getByRole("region", { name: "Fila de solicitações", exact: true });

async function openCentral(page: Page) {
  await page.goto("/#central-celula");
  await page.getByRole("tab", { name: "Solicitações", exact: true }).click();
}

async function capture(page: Page, path: string, locator: ReturnType<Page["getByRole"]>) {
  await locator.scrollIntoViewIfNeeded();
  await page.screenshot({ path, animations: "disabled" });
}

test.beforeEach(async ({ request }) => resetHarness(request));

for (const width of [390, 1280]) {
  test(`líder pede os dois tipos, a Central decide e a mesma conta consulta o resultado em ${width}`, async ({ page, browser }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const data = fixture();
    let leaderRole: Role = "lider_celula";
    const leaderSafety = await start(page, data, () => leaderRole);
    await page.goto("/#enviar");
    await expect(form(page)).toBeVisible();
    await form(page).getByLabel("Nome da célula", { exact: true }).fill("Célula do Lago");
    await form(page).getByLabel("Bairro", { exact: true }).fill("Bairro Fictício");
    await form(page).getByLabel("Cobertura espiritual", { exact: true }).fill("Equipe Fictícia");
    await form(page).getByRole("button", { name: ana.nome, exact: true }).click();
    await capture(page, testInfo.outputPath(`lider-pede-${width}.png`), form(page).getByRole("button", { name: "Enviar para aprovação" }));
    data.creationError = "Ficha ativa não encontrada.";
    await form(page).getByRole("button", { name: "Enviar para aprovação" }).click();
    await expect(form(page).getByRole("alert")).toHaveText(data.creationError);
    await expect(form(page).getByLabel("Nome da célula", { exact: true })).toHaveValue("Célula do Lago");
    data.creationError = "";
    await form(page).getByRole("button", { name: "Enviar para aprovação" }).click();
    await expect(history(page)).toContainText("Aguardando");

    await page.goto("/#minha-celula");
    await page.getByRole("tab", { name: "Solicitações", exact: true }).click();
    await expect(history(page)).toContainText("Célula do Lago");
    await form(page).getByLabel("Tipo de pedido").selectOption("nomeacao");
    await form(page).getByRole("button", { name: beto.nome, exact: true }).click();
    await form(page).getByRole("button", { name: "Enviar para aprovação" }).click();
    await expect(history(page)).toContainText("Nomeação de líder");
    await expect(history(page).getByText("Aguardando", { exact: true })).toHaveCount(2);
    await expect(oldHistory(page)).toContainText("Alterar dia");
    await capture(page, testInfo.outputPath(`lider-acompanha-${width}.png`), history(page));

    const central = await browser.newPage({ viewport: { width, height: 1000 }, serviceWorkers: "block" });
    try {
      const centralSafety = await start(central, data, () => "pastor");
      await openCentral(central);
      await expect(oldQueue(central)).toContainText("Alterar dia");
      const opening = queue(central).getByRole("article").filter({ hasText: "Célula do Lago" });
      const nomination = queue(central).getByRole("article").filter({ hasText: cell.nome });
      await opening.getByRole("button", { name: "Recusar", exact: true }).click();
      await expect(opening.getByRole("button", { name: "Confirmar recusa" })).toBeDisabled();
      await opening.getByRole("textbox", { name: "Motivo da recusa (obrigatório)" }).fill(reason);
      await capture(central, testInfo.outputPath(`central-recusa-${width}.png`), opening);
      await opening.getByRole("button", { name: "Confirmar recusa" }).click();
      await expect(opening).toHaveCount(0);
      await expect(nomination).toBeVisible();

      await nomination.getByRole("button", { name: "Aprovar nomeação" }).click();
      await expect(nomination).toContainText("um acesso ativo ao painel e o Reencontro registrado");
      await expect(nomination).toContainText("sairá da lista de membros");
      expect(data.writes).toHaveLength(4);
      await capture(central, testInfo.outputPath(`central-confirma-${width}.png`), nomination);
      const approvalError = width === 390 ? "A pessoa ainda não fez o Reencontro." : "A pessoa precisa ter um acesso ativo.";
      data.approvalError = `liderId: ${approvalError}`;
      await nomination.getByRole("button", { name: "Confirmar aprovação" }).click();
      await expect(nomination.getByRole("alert")).toHaveText(approvalError);
      await expect(oldQueue(central)).toContainText("Alterar dia");
      data.approvalError = "";
      await nomination.getByRole("button", { name: "Confirmar aprovação" }).click();
      await expect(queue(central)).toContainText("Sem pedidos pendentes.");
      await expect(oldQueue(central)).toContainText("Alterar dia");
      expectCleanBrowser({ ...centralSafety, consoleErrors: centralSafety.consoleErrors.filter(
        message => !/^Failed to load resource: the server responded with a status of 422\b/.test(message),
      ) });
    } finally {
      await central.close();
    }

    await history(page).getByRole("button", { name: "Atualizar histórico" }).click();
    await expect(history(page)).toContainText("Aprovada");
    await expect(history(page)).toContainText(reason);
    await capture(page, testInfo.outputPath(`resultado-lider-${width}.png`), history(page));
    leaderRole = "membro";
    await page.reload();
    await expect(history(page)).toContainText("Rejeitada");
    await expect(history(page)).toContainText("Aprovada");
    await expect(history(page)).toContainText(reason);
    await expect(form(page)).toHaveCount(0);
    await expect(oldHistory(page)).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Enviar", exact: true })).toHaveCount(0);
    await capture(page, testInfo.outputPath(`resultado-ex-lider-${width}.png`), history(page));
    expect(data.reads.filter(read => read.role === "membro").map(read => read.path)).toEqual([`${base}/meus`]);
    const openingBody = { id: data.requests[0]!.id, pessoa_id: ana.id, nome: "Célula do Lago", bairro: "Bairro Fictício", cobertura: "Equipe Fictícia" };
    expect(data.writes).toEqual([
      { role: "lider_celula", path: base, body: openingBody },
      { role: "lider_celula", path: base, body: openingBody },
      { role: "lider_celula", path: base, body: { id: expect.any(String), pessoa_id: beto.id, celula_id: cell.id } },
      { role: "pastor", path: `${base}/${data.requests[0]!.id}/recusar`, body: { motivo: reason } },
      { role: "pastor", path: `${base}/${data.requests[1]!.id}/aprovar`, body: null },
      { role: "pastor", path: `${base}/${data.requests[1]!.id}/aprovar`, body: null },
    ]);
    expectCleanBrowser({ ...leaderSafety, consoleErrors: leaderSafety.consoleErrors.filter(
      message => !/^Failed to load resource: the server responded with a status of 404\b/.test(message),
    ) });
  });
}

for (const scenario of ["padrao", "fechado", "sem-rota", "anterior"] as const) {
  test(`mantém a lista anterior com o cenário ${scenario}`, async ({ page }) => {
    const data = fixture(scenario === "padrao" ? "novo" : scenario);
    const safety = await start(page, data, () => "pastor", scenario !== "padrao");
    await openCentral(page);
    await expect(oldQueue(page)).toContainText("Alterar dia");
    if (scenario === "anterior") {
      await expect(queue(page)).toContainText("Sem pedidos pendentes.");
      await expect.poll(() => data.reads.some(read => read.path.endsWith("/meus") && read.status === 404)).toBeTruthy();
      await expect(queue(page).getByRole("alert")).toHaveCount(0);
    } else if (scenario === "padrao") {
      // Servidor aberto e nenhuma chave forçada: a fila nova aparece no painel como ele vai ao ar.
      await expect(queue(page)).toContainText("Sem pedidos pendentes.");
      await expect.poll(() => [...new Set(data.reads.map(read => read.path))].sort())
        .toEqual([base, `${base}/capacidade`, `${base}/meus`]);
      expect(data.reads.filter(read => read.status !== 200)).toEqual([]);
      await expect(oldQueue(page)).toContainText("Alterar dia");
    } else {
      await expect.poll(() => data.reads.length).toBe(1);
      await expect(queue(page)).toHaveCount(0);
    }
    expect(data.writes).toEqual([]);
    expectCleanBrowser({ ...safety, consoleErrors: safety.consoleErrors.filter(
      message => !/^Failed to load resource: the server responded with a status of 404\b/.test(message)
        || !data.reads.some(read => read.status === 404),
    ) });
  });
}

const exemplo: Request = {
  id: "pedido-ensaio", pessoa_id: ana.id, celula_id: cell.id, celula_nome: cell.nome, candidato: ana.nome,
  nome: null, bairro: null, cobertura: null, situacao: "aguardando",
  criada_em: "2026-12-28T12:00:00Z", decidida_em: null, motivo_recusa: null,
};

for (const [width, residual] of [[390, "operador"], [1280, "lider_consol"]] as const) {
  test(`acertos: Perfil mantém histórico para ${residual}, na sessão aberta e recarregada em ${width}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    let role: Role = "lider_celula";
    const data = fixture();
    data.grantEnviar = false;
    data.residual = residual;
    data.requests.push({ ...exemplo, situacao: "rejeitada", motivo_recusa: reason });
    const safety = await start(page, data, () => role);
    await page.goto("/#minha-celula");
    await expect(page.getByRole("tab", { name: "Solicitações", exact: true })).toBeVisible();

    role = residual;
    await page.goto("/#dashboard");
    await page.goto("/#minha-celula");
    await expect(page.getByRole("heading", { name: "Nenhuma célula vinculada" })).toBeVisible();
    await expect(history(page)).toHaveCount(0);

    data.reads.length = 0;
    await page.goto("/#perfil");
    await expect(history(page)).toContainText(reason);
    await expect(history(page)).toContainText("Rejeitada");
    await expect(form(page)).toHaveCount(0);
    await expect(queue(page)).toHaveCount(0);
    await capture(page, testInfo.outputPath(`perfil-sessao-aberta-${width}.png`), history(page));

    data.requests[0] = { ...data.requests[0]!, candidato: null, celula_nome: null, celula_id: null };
    await page.reload();
    await expect(history(page)).toContainText("Célula indisponível");
    await expect(history(page)).toContainText("Ficha indisponível");
    await expect(history(page)).toContainText("Nomeação de líder");
    await expect(history(page)).toContainText(reason);
    await expect(history(page)).not.toContainText(cell.nome);
    await expect(form(page)).toHaveCount(0);
    await expect(queue(page)).toHaveCount(0);
    await capture(page, testInfo.outputPath(`perfil-recarregado-${width}.png`), history(page));
    expect(data.reads.map(entry => entry.path)).toEqual([`${base}/meus`, `${base}/meus`]);
    expect(data.writes).toEqual([]);

    data.mode = "fechado";
    await history(page).getByRole("button", { name: "Atualizar histórico" }).click();
    await expect(history(page)).toHaveCount(0);
    expect(safety.externalRequests).toEqual([]);
    expect(safety.pageErrors).toEqual([]);
  });

  test(`acertos: Central aprova apesar da falha isolada no histórico em ${width}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const data = fixture();
    data.historyTransient = true;
    data.requests.push({ ...exemplo });
    const safety = await start(page, data, () => "pastor");
    await openCentral(page);
    const approve = queue(page).getByRole("button", { name: "Aprovar nomeação" });
    await expect.poll(() => data.reads.some(entry => entry.path.endsWith("/meus") && entry.status === 503)).toBeTruthy();
    await expect(approve).toBeEnabled();
    await expect(queue(page).getByRole("button", { name: "Recusar", exact: true })).toHaveCount(0);
    await approve.click();
    await capture(page, testInfo.outputPath(`aprovar-com-historico-indisponivel-${width}.png`), queue(page));
    await queue(page).getByRole("button", { name: "Confirmar aprovação" }).click();
    await expect(queue(page)).toContainText("Pedido aprovado.");
    expect(data.writes.map(entry => entry.path)).toEqual([`${base}/${exemplo.id}/aprovar`]);
    expect(safety.externalRequests).toEqual([]);
    expect(safety.pageErrors).toEqual([]);
  });

  test(`acertos: os dois pedidos ficam em Minha Célula sem Enviar em ${width}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const data = fixture();
    data.grantEnviar = false;
    data.residual = width === 1280 ? residual : null;
    const safety = await start(page, data, () => "lider_celula");
    await page.goto("/#enviar");
    await expect(page.getByRole("heading", { name: "Painel de Hoje", exact: true, level: 1 })).toBeVisible();
    await page.goto("/#minha-celula");
    await page.getByRole("tab", { name: "Solicitações", exact: true }).click();
    const requestForm = form(page);
    const type = requestForm.getByLabel("Tipo de pedido");
    await type.selectOption("abertura");
    await requestForm.getByLabel("Nome da célula").fill("Célula do Lago");
    await requestForm.getByLabel("Bairro", { exact: true }).fill("Bairro Fictício");
    await requestForm.getByLabel("Cobertura espiritual").fill("Equipe Fictícia");
    await requestForm.getByRole("button", { name: ana.nome, exact: true }).click();
    await capture(page, testInfo.outputPath(`minha-celula-abertura-${width}.png`), requestForm);
    await requestForm.getByRole("button", { name: "Enviar para aprovação" }).click();
    await expect(history(page)).toContainText("Célula do Lago");
    await type.selectOption("nomeacao");
    await requestForm.getByRole("button", { name: beto.nome, exact: true }).click();
    await requestForm.getByRole("button", { name: "Enviar para aprovação" }).click();
    await expect(history(page)).toContainText("Nomeação de líder");
    expect(data.writes.map(entry => entry.body)).toEqual([
      { id: expect.any(String), pessoa_id: ana.id, nome: "Célula do Lago", bairro: "Bairro Fictício", cobertura: "Equipe Fictícia" },
      { id: expect.any(String), pessoa_id: beto.id, celula_id: cell.id },
    ]);
    expect(safety.externalRequests).toEqual([]);
    expect(safety.pageErrors).toEqual([]);
  });
}
