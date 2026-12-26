import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";

import type { Contact } from "../src/lib/contacts-api";
import { HIDDEN_FEATURES } from "../src/lib/hidden-features";
import { API_URL, APP_URL, armBrowserSafety, expectCleanBrowser, loginThroughUi, resetHarness, showHiddenFeatures } from "./support/helpers";

/**
 * CAP58c E2 — detalhe de avaliação por contrato, nos dois callers (Contatos e Enviar).
 * Tudo simulado e sintético via page.route: o contrato v1 (`enviar-detalhe-v1`) é
 * FUTURO e não existe em nenhum backend publicado. Nenhum POST é feito aqui; o gate
 * global additive404 não muda: os 404/500 esperados são contados por este spec.
 */
type Detalhe =
  | { kind: "antigo" } | { kind: "status"; status: number; detail: string }
  | { kind: "v1"; body: Record<string, unknown> };

const cors = { "Access-Control-Allow-Origin": APP_URL, "Cache-Control": "no-store" };
const pessoa: Contact = {
  id: "cap58c-pessoa", nome: "Pessoa sintética CAP58c", telefone: "5500000000058", email: null, genero: null, tipo: "membro",
  etapa: "discipular", subetapa: null, acompanhamento: null, semInteresse: false, semInteresseMotivo: null, presencasCelula: 0,
  aceitouJesus: true, celulaId: null, liderId: null, aptoLider: true, liderDeCelula: false, arquivada: false,
};
const antigo = {
  pessoa_id: pessoa.id, nome: pessoa.nome, apto_lider: true, origem: "legado",
  pendencias: { situacao: "apto_para_avaliacao", status_regras: "regra sintética", aviso_legado: "origem legada", pendencias: [] }, avaliacoes: [],
};
const decisao = {
  id: "cap58c-d1", ordem: 3, decisao: "nao_apto", origem: "avaliacao", motivo: "Motivo sintético CAP58c", tipo: "nao_apto_no_momento",
  autor: { id: "cap58c-autor", nome: "Autor sintético" }, criada_em: "2026-12-01T12:00:00Z", versao_regras: "enviar-sem-criterios-v0", retifica_avaliacao_id: null,
};
function v1(over: Record<string, unknown> = {}) {
  return {
    contrato: "enviar-detalhe-v1",
    pessoa: { id: pessoa.id, nome: pessoa.nome, arquivada: false, csim: false },
    regras: { versao: "enviar-sem-criterios-v0", status: "criterios_indisponiveis" },
    criterios: [{ criterio: "uv", estado: "nao_informada" }, { criterio: "cd", estado: "nao_informada" }, { criterio: "reencontro", estado: "nao_informada" }],
    indicacao_administrativa: { apto_lider: true, prova_formacao: false, quem_altera: "admin" },
    efeito_operacional: "nenhum", decisoes: [], decisao_vigente: null,
    escrita: { estado: "fechada", motivo: "capacidade_desligada", opcoes: [] },
    ...over,
  };
}

async function fulfill(route: Route, status: number, data: unknown) {
  await route.fulfill({ status, headers: cors, contentType: "application/json", body: JSON.stringify(data) });
}

async function fixtures(page: Page, detalhe: Detalhe) {
  const state = { detalhe, writes: [] as string[], detailReads: 0, errors: 0 };
  await page.route(`${API_URL}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (method === "OPTIONS") {
      await route.fulfill({ status: 204, headers: { "Access-Control-Allow-Origin": APP_URL, "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS" } });
      return;
    }
    if (method !== "GET") { state.writes.push(`${method} ${path}`); await fulfill(route, 405, { detail: "Escrita bloqueada no spec CAP58c E2" }); return; }
    if (path === `/enviar/pessoas/${pessoa.id}/avaliacoes`) {
      state.detailReads += 1;
      const d = state.detalhe;
      if (d.kind === "antigo") await fulfill(route, 200, antigo);
      else if (d.kind === "v1") await fulfill(route, 200, d.body);
      else { state.errors += 1; await fulfill(route, d.status, { detail: d.detail }); }
      return;
    }
    if (path === "/enviar/pessoas" || path === "/enviar/historico") { await fulfill(route, 200, { items: [], total: 0, page: 1, page_size: 25 }); return; }
    if (path === "/contacts/lookup") { await fulfill(route, 200, { items: [pessoa], total: 1, page: 1, pageSize: 25 }); return; }
    if (path === "/cells/lookup") { await fulfill(route, 200, { items: [], total: 0, page: 1, pageSize: 25 }); return; }
    if (path === "/cell-requests") { await fulfill(route, 200, { items: [], total: 0, page: 1, pageSize: 50 }); return; }
    if (path === "/multiplicacoes") { await fulfill(route, 200, { pendentes: [], registradas: [] }); return; }
    if (path === "/contacts") { await fulfill(route, 200, { items: [pessoa], page: 1, pageSize: 50, total: 1 }); return; }
    if (path === `/contacts/${pessoa.id}`) { await fulfill(route, 200, pessoa); return; }
    if (path === "/cells") { await fulfill(route, 200, { items: [], page: 1, pageSize: 200, total: 0 }); return; }
    await route.fallback();
  });
  return state;
}

const painel = (page: Page) => page.getByRole("region", { name: "Avaliação de aptidão à liderança", exact: true });
const callers = {
  Contatos: async (page: Page) => {
    await page.goto("/gestao#contatos");
    await page.getByRole("button", { name: `Abrir pessoa: ${pessoa.nome}`, exact: true }).click();
  },
  Enviar: async (page: Page) => {
    await page.goto("/#enviar");
    await page.getByRole("region", { name: "Avaliar aptidão", exact: true }).getByRole("button", { name: pessoa.nome, exact: true }).click();
  },
};
const expectedHttpError = /^Failed to load resource: the server responded with a status of (404|500)\b/;
function expectSafe(safety: Awaited<ReturnType<typeof armBrowserSafety>>, state: { writes: string[]; errors: number }) {
  expect(state.writes).toEqual([]);
  expect(safety.consoleErrors.filter((m) => expectedHttpError.test(m))).toHaveLength(state.errors);
  expectCleanBrowser({ ...safety, consoleErrors: safety.consoleErrors.filter((m) => !expectedHttpError.test(m)) });
}

test.beforeEach(async ({ request }) => resetHarness(request));

for (const [name, open] of Object.entries(callers)) {
  test.describe(`CAP58c E2 — caller ${name}`, () => {
    test("contrato antigo: formato não reconhecido, sem formulário e sem aptidão inferida", async ({ page }) => {
      const safety = await armBrowserSafety(page);
      if (name === "Enviar") await showHiddenFeatures(page);
      await loginThroughUi(page);
      const state = await fixtures(page, { kind: "antigo" });
      await open(page);
      await expect(painel(page).getByText("Formato de avaliação não reconhecido nesta versão; nada é mostrado como aptidão.", { exact: true })).toBeVisible();
      await expect(painel(page).locator("form")).toHaveCount(0);
      await expect(painel(page)).not.toContainText(/não apto|\bApto\b|Indicação administrativa/i);
      expect(state.detailReads).toBe(1);
      expectSafe(safety, state);
    });

    test("404 do detalhe: alerta como hoje, sem indisponibilidade nem formulário", async ({ page }) => {
      const safety = await armBrowserSafety(page);
      if (name === "Enviar") await showHiddenFeatures(page);
      await loginThroughUi(page);
      const state = await fixtures(page, { kind: "status", status: 404, detail: "Not Found" });
      await open(page);
      await expect(painel(page).getByRole("alert")).toHaveText("Not Found");
      await expect(painel(page).locator("form")).toHaveCount(0);
      await expect(painel(page).getByRole("button", { name: "Repetir consulta" })).toHaveCount(0);
      await expect(painel(page)).not.toContainText(/indispon/i);
      expectSafe(safety, state);
    });

    test("500 e Repetir consulta: volta ao detalhe v1 fechado", async ({ page }) => {
      const safety = await armBrowserSafety(page);
      if (name === "Enviar") await showHiddenFeatures(page);
      await loginThroughUi(page);
      const state = await fixtures(page, { kind: "status", status: 500, detail: "Falha sintética CAP58c" });
      await open(page);
      await expect(painel(page).getByRole("alert")).toHaveText("Falha sintética CAP58c");
      state.detalhe = { kind: "v1", body: v1() };
      await painel(page).getByRole("button", { name: "Repetir consulta", exact: true }).click();
      await expect(painel(page).getByText("Registro de decisões ainda não liberado.", { exact: true })).toBeVisible();
      expect(state.detailReads).toBe(2);
      expectSafe(safety, state);
    });

    for (const width of [390, 1440]) {
      test(`v1 com decisão e escrita fechada em ${width}px: rótulos exatos, sem formulário e axe limpo`, async ({ page }) => {
        const safety = await armBrowserSafety(page);
        if (name === "Enviar") await showHiddenFeatures(page);
        await page.setViewportSize({ width, height: 1000 });
        await loginThroughUi(page);
        const state = await fixtures(page, { kind: "v1", body: v1({ decisoes: [decisao], decisao_vigente: { id: decisao.id, decisao: decisao.decisao, origem: decisao.origem, tipo: decisao.tipo, criada_em: decisao.criada_em } }) });
        await open(page);
        const p = painel(page);
        await expect(p.getByText("Indicação administrativa: sim (não comprova formação)", { exact: true })).toBeVisible();
        await expect(p.getByText("Última decisão pastoral: Não apto neste momento (decisão pastoral)", { exact: true })).toBeVisible();
        await expect(p.getByText("Reencontro: marcado pelo administrador", { exact: true })).toBeVisible();
        const uvVisivel = name === "Enviar" || !HIDDEN_FEATURES.universidadeVida;
        const cdVisivel = name === "Enviar" || !HIDDEN_FEATURES.capacitacaoDestino;
        await expect(p.getByText("UV: não informada", { exact: true })).toHaveCount(uvVisivel ? 1 : 0);
        await expect(p.getByText("CD: não informada", { exact: true })).toHaveCount(cdVisivel ? 1 : 0);
        await expect(p.getByText("Registro de decisões ainda não liberado.", { exact: true })).toBeVisible();
        await expect(p.locator("form")).toHaveCount(0);
        await expect(p).not.toContainText(/\bApto\b/);
        await p.locator("summary").click();
        await expect(p.getByText("Motivo sintético CAP58c", { exact: true })).toBeVisible();
        const axe = await new AxeBuilder({ page }).include('section[aria-label="Avaliação de aptidão à liderança"]').analyze();
        expect(axe.violations).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        expectSafe(safety, state);
      });

      test(`v1 habilitada em ${width}px: opções só do servidor, formulário acessível e nenhum POST`, async ({ page }) => {
        const safety = await armBrowserSafety(page);
        if (name === "Enviar") await showHiddenFeatures(page);
        await page.setViewportSize({ width, height: 1000 });
        await loginThroughUi(page);
        const state = await fixtures(page, { kind: "v1", body: v1({ escrita: { estado: "habilitada", motivo: null, opcoes: ["nao_apto", "reconhecer_legado"] } }) });
        await open(page);
        const p = painel(page);
        await expect(p.getByText("Nenhuma decisão pastoral registrada.", { exact: true }).first()).toBeVisible();
        await expect(p.getByLabel("Decisão", { exact: true }).locator("option")).toHaveText(["Registrar: não apto neste momento", "Reconhecer indicação administrativa existente"]);
        await expect(p.getByLabel("Motivo obrigatório")).toHaveAttribute("maxlength", "300");
        const axe = await new AxeBuilder({ page }).include('section[aria-label="Avaliação de aptidão à liderança"]').analyze();
        expect(axe.violations).toEqual([]);
        expectSafe(safety, state);
      });
    }
  });
}

test("CAP58c E2 — Contatos com UV e CD visíveis em simulação volta a exibir os dois critérios", async ({ page }) => {
  const safety = await armBrowserSafety(page);
  await showHiddenFeatures(page);
  await loginThroughUi(page);
  const state = await fixtures(page, { kind: "v1", body: v1() });
  await callers.Contatos(page);
  const p = painel(page);
  await expect(p.getByText("UV: não informada", { exact: true })).toBeVisible();
  await expect(p.getByText("CD: não informada", { exact: true })).toBeVisible();
  await expect(p.getByText("Reencontro: marcado pelo administrador", { exact: true })).toBeVisible();
  expectSafe(safety, state);
});
