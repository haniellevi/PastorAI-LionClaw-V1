import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page, type Route } from "@playwright/test";

import type { MeResult } from "../src/lib/api";
import { HIDDEN_FEATURES } from "../src/lib/hidden-features";
import { API_URL, APP_URL, armBrowserSafety, expectCleanBrowser, loginThroughUi, resetHarness, showHiddenFeatures } from "./support/helpers";

/**
 * CAP58b: o backend publicado não tem rotas /enviar. O modo "publicado" (404) é
 * opt-in deste spec; os demais specs continuam exercendo o contrato futuro (200).
 * O gate global additive404 não é alterado: os 404 esperados são contados aqui.
 */
type Mode = "publicado404" | "contratoFuturo200";
interface Fixture {
  mode: Mode;
  role: "admin" | "pastor" | "lider_celula";
  holdPessoas: Promise<void> | null;
  enviar: Array<{ method: string; path: string; status: number }>;
  contactLookups: number;
  capacidade404: number;
  meus404: number;
  writes: Array<{ method: string; path: string }>;
}

const cors = { "Access-Control-Allow-Origin": APP_URL, "Cache-Control": "no-store" };
const person = { id: "cap58b-pessoa", nome: "Pessoa sintética CAP58b", telefone: "5500000000000", email: null, celulaId: null, tipo: "membro" };
// CAP58c E2: detalhe no contrato v1 FUTURO (sintético, escrita habilitada); o formato antigo não mostra formulário.
const evaluation = {
  contrato: "enviar-detalhe-v1",
  pessoa: { id: person.id, nome: person.nome, arquivada: false, csim: false },
  regras: { versao: "enviar-sem-criterios-v0", status: "criterios_indisponiveis" },
  criterios: [{ criterio: "uv", estado: "nao_informada" }, { criterio: "cd", estado: "nao_informada" }, { criterio: "reencontro", estado: "nao_informada" }],
  indicacao_administrativa: { apto_lider: false, prova_formacao: false, quem_altera: "admin" },
  efeito_operacional: "nenhum", decisoes: [], decisao_vigente: null,
  escrita: { estado: "habilitada", motivo: null, opcoes: ["nao_apto"] },
};

async function fulfill(route: Route, status: number, data: unknown) {
  await route.fulfill({ status, headers: cors, contentType: "application/json", body: JSON.stringify(data) });
}

async function fixtures(page: Page, mode: Mode, role: Fixture["role"] = "admin"): Promise<Fixture> {
  const fixture: Fixture = { mode, role, holdPessoas: null, enviar: [], contactLookups: 0, capacidade404: 0, meus404: 0, writes: [] };
  await page.route(`${API_URL}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (method === "OPTIONS") {
      await route.fulfill({ status: 204, headers: { "Access-Control-Allow-Origin": APP_URL, "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS" } });
      return;
    }
    if (method !== "GET") fixture.writes.push({ method, path });
    if (path === "/auth/me" && fixture.role !== "admin") {
      const label = fixture.role === "pastor" ? "Pastor de exemplo" : "Líder de exemplo";
      await fulfill(route, 200, { appUserId: "00000000-0000-4000-8000-000000000001", churchId: "00000000-0000-4000-8000-000000000002", email: "admin.e2e@example.test", nome: label, chatNome: label, roles: [fixture.role], isOwner: false, igrejaNome: "Igreja Laboratório", igrejaLogoUrl: null } satisfies MeResult);
      return;
    }
    if (method === "GET" && path === "/roles/permissions") { await fulfill(route, 200, { matriz: { pastor: ["dashboard", "central-celula", "minha-celula", "enviar"], lider_celula: ["dashboard", "minha-celula", "enviar"] } }); return; }
    if (method === "GET" && path === "/enviar/pedidos-lideranca/capacidade") {
      if (fixture.mode === "publicado404") {
        fixture.capacidade404 += 1;
        await fulfill(route, 404, { detail: "Not Found" });
      } else {
        await fulfill(route, 200, { solicitar: false, aprovar: false });
      }
      return;
    }
    if (method === "GET" && path === "/enviar/pedidos-lideranca/meus") {
      fixture.meus404 += 1;
      await fulfill(route, 404, { detail: "Not Found" });
      return;
    }
    if (path.startsWith("/enviar/")) {
      const collection = method === "GET" && (path === "/enviar/pessoas" || path === "/enviar/historico");
      if (collection && path === "/enviar/pessoas" && fixture.holdPessoas) await fixture.holdPessoas;
      if (fixture.mode === "publicado404" || !collection && method !== "GET") {
        fixture.enviar.push({ method, path, status: 404 });
        await fulfill(route, 404, { detail: "Not Found" });
        return;
      }
      fixture.enviar.push({ method, path, status: 200 });
      if (collection) await fulfill(route, 200, { items: [], total: 0, page: 1, page_size: 25 });
      else await fulfill(route, 200, evaluation);
      return;
    }
    if (method === "GET" && path === "/contacts/lookup") { fixture.contactLookups += 1; await fulfill(route, 200, { items: [person], total: 1, page: 1, pageSize: 25 }); return; }
    if (method === "GET" && path === "/cells/lookup") { await fulfill(route, 200, { items: [], total: 0, page: 1, pageSize: 25 }); return; }
    if (method === "GET" && path === "/cell-requests") { await fulfill(route, 200, { items: [], total: 0, page: 1, pageSize: 50 }); return; }
    if (method === "GET" && path === "/multiplicacoes") {
      await fulfill(route, 200, { pendentes: [{ id: "cap58b-mult", celula_id: "c", solicitante_id: null, tipo: "multiplicacao", status: "aguardando", payload_proposto: { nome_nova_celula: "Nova célula sintética" }, created_at: "2026-10-18T12:00:00Z" }], registradas: [] });
      return;
    }
    await route.fallback();
  });
  await page.reload();
  return fixture;
}

const expected404 = /^Failed to load resource: the server responded with a status of 404\b/;
function expectOnly404s(safety: Awaited<ReturnType<typeof armBrowserSafety>>, fixture: Fixture) {
  const count = fixture.enviar.filter((entry) => entry.status === 404).length + fixture.capacidade404 + fixture.meus404;
  expect(safety.consoleErrors.filter((message) => expected404.test(message))).toHaveLength(count);
  expectCleanBrowser({ ...safety, consoleErrors: safety.consoleErrors.filter((message) => !expected404.test(message)) });
}
const panorama = (page: Page) => page.getByRole("region", { name: "Pessoas e histórico de Enviar" });
const aptidao = (page: Page) => page.getByRole("region", { name: "Avaliar aptidão", exact: true });
/** Menor vão entre vizinhos do grupo: lateral na mesma linha, vertical quando um desce. */
const menorVao = (grupo: Locator) => grupo.evaluate((el) => {
  const caixas = [...el.children].map((filho) => filho.getBoundingClientRect());
  return Math.min(...caixas.slice(1).map((caixa, i) => Math.max(caixa.left - caixas[i]!.right, caixa.top - caixas[i]!.bottom)));
});

test.beforeEach(async ({ request }) => resetHarness(request));

for (const role of ["admin", "pastor", "lider_celula"] as const) {
  test(`panorama e pedidos escondidos: Enviar não pede rotas indisponíveis, não trava em Verificando e mantém atalhos (${role})`, async ({ page }, testInfo) => {
    test.skip(!HIDDEN_FEATURES.panoramaEnviar || !HIDDEN_FEATURES.pedidoAbrirCelula || !HIDDEN_FEATURES.pedidoNomearLider, "Uma das partes escondidas de Enviar voltou ao painel.");
    const safety = await armBrowserSafety(page);
    // A capacidade é perguntada de novo a cada 15 s. A conta usa os 404 que o navegador recebeu de fato
    // (pedido cortado por um recarregamento não escreve no console) e espera o console alcançá-los.
    const recebidos = { capacidade404: 0, meus404: 0 };
    page.on("response", (response) => {
      if (response.status() !== 404) return;
      const { pathname } = new URL(response.url());
      if (pathname === "/enviar/pedidos-lideranca/capacidade") recebidos.capacidade404 += 1;
      if (pathname === "/enviar/pedidos-lideranca/meus") recebidos.meus404 += 1;
    });
    await loginThroughUi(page);
    const fixture = await fixtures(page, "publicado404", role);
    const before = fixture.contactLookups;
    const isLeader = role === "lider_celula";
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/#enviar");
      await page.reload();
      await expect(page.getByRole("heading", { name: "Enviar", exact: true, level: 1 })).toBeVisible();
      await expect(panorama(page)).toHaveCount(0);
      await expect(page.locator(".ops-v2")).not.toContainText("indisponível nesta versão do servidor");
      await expect(page.locator(".ops-v2")).not.toContainText("Verificando");
      const nav = page.getByRole("navigation", { name: "Ações de Enviar", exact: true });
      await expect(nav.getByRole("link", { name: "Solicitar multiplicação em Minha Célula", exact: true })).toBeVisible();
      await expect(nav.getByRole("link", { name: /^Iniciar/ })).toHaveCount(0);
      if (isLeader) {
        await expect(nav.getByRole("link", { name: "Decidir na Central de Célula", exact: true })).toHaveCount(0);
        await expect(aptidao(page)).toHaveCount(0);
      } else {
        await expect(nav.getByRole("link", { name: "Decidir na Central de Célula", exact: true })).toBeVisible();
        expect(await menorVao(nav)).toBeGreaterThanOrEqual(8);
        await expect(aptidao(page)).toContainText(role === "admin"
          ? "A avaliação de aptidão já funciona no cadastro da pessoa, em Admin, Pessoas."
          : "Procure a administração da igreja para a avaliação de aptidão.");
        await expect(page.getByText("Nova célula sintética", { exact: true })).toBeVisible();
      }
      await expect(page.getByRole("region", { name: "Meus pedidos", exact: true })).toBeVisible();
      await expect(page.getByRole("region", { name: "Nomeações", exact: true })).toHaveCount(0);
      const axe = await new AxeBuilder({ page }).include(".ops-v2").analyze();
      expect(axe.violations).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath(`enviar-${role}-${width}.png`), fullPage: true });
    }
    expect(fixture.enviar).toEqual([]);
    expect(fixture.contactLookups).toBe(before);
    expect(fixture.writes).toEqual([]);
    await expect.poll(() => recebidos.capacidade404).toBeGreaterThan(0);
    await expect(async () => expectOnly404s(safety, { ...fixture, ...recebidos })).toPass({ timeout: 5_000 });
  });
}

test("pastor com backend publicado (404): indisponibilidade explícita, sem lookup, detalhe ou POST da Aptidão", async ({ page }) => {
  const safety = await armBrowserSafety(page);
  await showHiddenFeatures(page);
  await loginThroughUi(page);
  const fixture = await fixtures(page, "publicado404");
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/#enviar");
    await expect(panorama(page).getByRole("status")).toHaveText("Leitura de pessoas do Enviar indisponível nesta versão do servidor. Isso não significa que não haja pessoas aptas ou pendentes.");
    await expect(aptidao(page).getByRole("status")).toHaveText("A lista de pessoas para avaliar ainda não aparece aqui. A avaliação fica no cadastro da pessoa: em Admin, toque em Pessoas, depois no nome, e procure Avaliação de aptidão à liderança. Só o administrador abre essa tela.");
    await expect(panorama(page)).not.toContainText("Nenhuma pessoa neste filtro.");
    await expect(panorama(page)).not.toContainText("Not Found");
    await expect(panorama(page).getByRole("button", { name: "Repetir consulta" })).toHaveCount(0);
    await expect(panorama(page).getByRole("search")).toHaveCount(0);
    await expect(page.locator("#enviar-pessoa")).toHaveCount(0);
    await expect(page.getByText("Nova célula sintética", { exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Meus pedidos", exact: true })).toBeVisible();
    // Links e botões vizinhos têm espaço entre si: nenhum fica colado no outro.
    expect(await menorVao(panorama(page).getByRole("navigation", { name: "Ações de Enviar" }))).toBeGreaterThanOrEqual(8);
    expect(await menorVao(panorama(page).getByRole("group", { name: "Visualização de Enviar" }))).toBeGreaterThanOrEqual(8);
    const axe = await new AxeBuilder({ page }).include(".ops-v2").analyze();
    expect(axe.violations).toEqual([]);
  }
  // Teclado: da aba Aptos para Histórico.
  await panorama(page).getByRole("button", { name: "Aptos", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(panorama(page).getByRole("button", { name: "Histórico", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panorama(page).getByRole("status")).toHaveText("Histórico do Enviar indisponível nesta versão do servidor. Os pedidos continuam em Meus pedidos e na Central de Célula.");
  await expect(aptidao(page).getByRole("status")).toContainText("ainda não aparece aqui");

  // Só GET das coleções, todos 404, terminando no histórico; nenhum detalhe ou ação.
  expect(fixture.enviar.length).toBeGreaterThanOrEqual(2);
  for (const entry of fixture.enviar) expect(["/enviar/pessoas", "/enviar/historico"]).toContain(entry.path);
  expect(fixture.enviar.every((entry) => entry.method === "GET" && entry.status === 404)).toBe(true);
  expect(fixture.enviar.at(-1)).toEqual({ method: "GET", path: "/enviar/historico", status: 404 });
  expect(fixture.writes).toEqual([]);
  expectOnly404s(safety, fixture);
});

test("resposta de pessoas retida: Aptidão verifica sem lookup e, ao liberar o 404, continua sem ação", async ({ page }) => {
  const safety = await armBrowserSafety(page);
  await showHiddenFeatures(page);
  await loginThroughUi(page);
  const fixture = await fixtures(page, "publicado404");
  let release!: () => void;
  fixture.holdPessoas = new Promise<void>((resolve) => { release = resolve; });
  const formLookups = fixture.contactLookups;
  await page.getByRole("navigation", { name: "Menu principal" })
    .getByRole("link", { name: "Enviar", exact: true }).click();
  await expect(aptidao(page).getByRole("status")).toHaveText("Verificando disponibilidade da avaliação…");
  await expect(page.locator("#enviar-pessoa")).toHaveCount(0);
  await expect(aptidao(page).getByRole("button")).toHaveCount(0);
  // Sem capacidade dos pedidos, nenhum formulário consulta pessoas.
  await expect.poll(() => fixture.contactLookups - formLookups).toBe(0);
  release();
  fixture.holdPessoas = null;
  await expect(aptidao(page).getByRole("status")).toContainText("ainda não aparece aqui");
  expect(fixture.contactLookups - formLookups).toBe(0);
  expect(fixture.enviar).toEqual([{ method: "GET", path: "/enviar/pessoas", status: 404 }]);
  expect(fixture.writes).toEqual([]);
  expectOnly404s(safety, fixture);
});

test("contrato futuro 200 → publicado 404 via Atualizar: painel desmonta, pessoa é limpa e nada é enviado", async ({ page }) => {
  const safety = await armBrowserSafety(page);
  await showHiddenFeatures(page);
  await loginThroughUi(page);
  const fixture = await fixtures(page, "contratoFuturo200");
  const before = fixture.contactLookups;
  await page.goto("/#enviar");
  await expect(page.locator("#enviar-pessoa")).toBeVisible();
  // Apenas a Aptidão tem capacidade neste ensaio.
  await expect.poll(() => fixture.contactLookups - before).toBe(1);
  await aptidao(page).getByRole("button", { name: person.nome, exact: true }).click();
  await expect(page.getByText("Decisão da coordenação", { exact: true })).toBeVisible();
  fixture.mode = "publicado404";
  // Retém o 404 para exercitar a transição: até a resposta, o painel já confirmado segue montado, com dois status.
  let release!: () => void;
  fixture.holdPessoas = new Promise<void>((resolve) => { release = resolve; });
  await page.getByRole("button", { name: "Atualizar", exact: true }).click();
  await expect(panorama(page).getByRole("status")).toHaveText("Carregando Enviar…");
  await expect(aptidao(page).getByRole("status")).toHaveText([`Selecionada: ${person.nome}`, "1 resultados · Página 1 de 1"]);
  release();
  // Lista exata: espera o painel ficar com um único status, o de indisponibilidade, por inteiro.
  await expect(aptidao(page).getByRole("status")).toHaveText(["A lista de pessoas para avaliar ainda não aparece aqui. A avaliação fica no cadastro da pessoa: em Admin, toque em Pessoas, depois no nome, e procure Avaliação de aptidão à liderança. Só o administrador abre essa tela."]);
  await expect(page.getByText("Decisão da coordenação", { exact: true })).toHaveCount(0);
  await expect(page.locator("#enviar-pessoa")).toHaveCount(0);
  expect(fixture.enviar.filter((entry) => entry.method !== "GET")).toEqual([]);
  expect(fixture.enviar.filter((entry) => entry.path.endsWith("/avaliacoes"))).toEqual([{ method: "GET", path: `/enviar/pessoas/${person.id}/avaliacoes`, status: 200 }]);
  expect(fixture.writes).toEqual([]);
  expectOnly404s(safety, fixture);
});

test("líder de célula com backend publicado (404): sem consulta do panorama e sem Central", async ({ page }) => {
  const safety = await armBrowserSafety(page);
  await showHiddenFeatures(page);
  await loginThroughUi(page);
  const fixture = await fixtures(page, "publicado404", "lider_celula");
  await page.goto("/#enviar");
  await expect(panorama(page)).toHaveCount(0);
  await expect(aptidao(page)).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Ações de Enviar" })
    .getByRole("link", { name: "Decidir na Central de Célula" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Meus pedidos", exact: true })).toBeVisible();
  const axe = await new AxeBuilder({ page }).include(".ops-v2").analyze();
  expect(axe.violations).toEqual([]);
  expect(fixture.enviar).toEqual([]);
  expect(fixture.writes).toEqual([]);
  expectOnly404s(safety, fixture);
});
