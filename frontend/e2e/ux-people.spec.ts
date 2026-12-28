import { expect, test, type Page, type Route } from "@playwright/test";

import type { Contact, CreateContactInput } from "@/lib/contacts-api";
import type { Page as ApiPage } from "@/lib/dashboard-api";
import { HIDDEN_FEATURES } from "../src/lib/hidden-features";
import {
  API_URL, APP_URL, armBrowserSafety, attachJson, harnessRequests, loginThroughUi,
  resetHarness, showHiddenFeatures, type BrowserSafety,
} from "./support/helpers";

const CELL_ID = "00000000-0000-4000-8000-000000000020";
const ACTOR_ID = "00000000-0000-4000-8000-000000000001";
const CONSOLIDATION_ID = "00000000-0000-4000-8000-000000000090";
const cors = {
  "Access-Control-Allow-Origin": APP_URL,
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, OPTIONS",
};

function person(index: number): Contact {
  return {
    id: `ux-person-${index}`, nome: `Pessoa Laboratório ${index}`,
    telefone: `55000000${String(index).padStart(4, "0")}`, email: null,
    genero: null, tipo: "membro", etapa: "discipular", subetapa: null,
    acompanhamento: null, semInteresse: false, semInteresseMotivo: null,
    presencasCelula: 0, aceitouJesus: false, celulaId: null, liderId: null,
    aptoLider: false, liderDeCelula: false, arquivada: false,
  };
}

async function json(route: Route, status: number, body: unknown) {
  await route.fulfill({ status, headers: cors, contentType: "application/json", body: JSON.stringify(body) });
}

async function peopleFixture(page: Page) {
  const people = Array.from({ length: 52 }, (_, i) => person(i + 1));
  people[0] = { ...people[0]!, nome: "Marina Laboratório", email: "marina@example.test", tipo: "visitante", etapa: "ganhar", subetapa: "novo_contato" };
  people[1] = { ...people[1]!, nome: "João Laboratório", tipo: "visitante", etapa: "ganhar", subetapa: "visitante", presencasCelula: 3, celulaId: CELL_ID };
  people[50] = { ...people[50]!, nome: "Rafael Laboratório", etapa: "consolidar", celulaId: CELL_ID, aceitouJesus: true };
  const archived = { ...person(99), nome: "Pessoa Arquivada Laboratório", arquivada: true };
  const reads: Array<{ page: number; pageSize: number; view: string }> = [];
  const writes: Array<{ path: string; body: unknown }> = [];
  const avaliacoes = new Map<string, Record<string, unknown>[]>();
  let createAttempts = 0;
  let decisionAttempts = 0;
  let stageAttempts = 0;
  const paged = (items: Contact[], pageNumber: number, pageSize: number): ApiPage<Contact> => ({
    items: items.slice((pageNumber - 1) * pageSize, pageNumber * pageSize),
    page: pageNumber, pageSize, total: items.length,
  });
  await page.route(`${API_URL}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (method === "OPTIONS") { await route.fulfill({ status: 204, headers: cors }); return; }
    // Contrato futuro de /enviar (200 e avaliação). Backend publicado sem /enviar: cap58b-enviar-indisponivel.spec.ts.
    if (method === "GET" && ["/enviar/pessoas", "/enviar/historico"].includes(path)) {
      await json(route, 200, { items: [], total: 0, page: 1, page_size: 25 }); return;
    }
    // CAP58c E2: detalhe no contrato v1 FUTURO (`enviar-detalhe-v1`), sintético; POST simulado, sem backend real.
    const evaluationMatch = /^\/enviar\/pessoas\/(ux-person-\d+)\/avaliacoes$/.exec(path);
    if (evaluationMatch && (method === "GET" || method === "POST")) {
      const id = evaluationMatch[1]!;
      const candidate = people.find(person => person.id === id)!;
      const history = avaliacoes.get(id) ?? [];
      if (method === "POST") {
        const input = request.postDataJSON();
        writes.push({ path, body: input });
        const row = { ...input, ordem: history.length + 1, tipo: input.decisao === "apto" ? "confirma_indicacao_administrativa" : "nao_apto_no_momento",
          autor: { id: ACTOR_ID, nome: "Coordenação Laboratório" }, criada_em: "2026-10-18T12:00:00Z", versao_regras: "enviar-sem-criterios-v0", retifica_avaliacao_id: input.retifica_avaliacao_id ?? null };
        history.unshift(row); avaliacoes.set(id, history);
        await json(route, 201, row); return;
      }
      const vigente = history[0] as Record<string, unknown> | undefined;
      await json(route, 200, {
        contrato: "enviar-detalhe-v1",
        pessoa: { id, nome: candidate.nome, arquivada: false, csim: false },
        regras: { versao: "enviar-sem-criterios-v0", status: "criterios_indisponiveis" },
        criterios: [{ criterio: "uv", estado: "nao_informada" }, { criterio: "cd", estado: "nao_informada" }, { criterio: "reencontro", estado: "nao_informada" }],
        indicacao_administrativa: { apto_lider: candidate.aptoLider, prova_formacao: false, quem_altera: "admin" },
        efeito_operacional: "nenhum",
        decisoes: history,
        decisao_vigente: vigente ? { id: vigente.id, decisao: vigente.decisao, origem: vigente.origem, tipo: vigente.tipo, criada_em: vigente.criada_em } : null,
        escrita: { estado: "habilitada", motivo: null, opcoes: ["nao_apto"] },
      }); return;
    }
    if (path === "/contacts" && method === "GET") {
      const pageNumber = Number(url.searchParams.get("page") ?? 1);
      const pageSize = Number(url.searchParams.get("pageSize") ?? 200);
      const view = url.searchParams.get("view") ?? "all";
      reads.push({ page: pageNumber, pageSize, view });
      const filtered = view === "arquivadas" ? [archived] : view === "visitante" ? people.filter((p) => p.tipo === "visitante") : people;
      await json(route, 200, paged(filtered, pageNumber, pageSize)); return;
    }
    if (path === "/cells" && method === "GET") {
      await json(route, 200, {
        items: [
          { id: CELL_ID, nome: "Célula Laboratório", liderId: ACTOR_ID, ativo: true, coberturaEspiritual: "Laboratório", diaReuniao: null, horario: null },
          { id: "ux-inactive-cell", nome: "Célula Inativa Laboratório", liderId: ACTOR_ID, ativo: false, coberturaEspiritual: "Laboratório", diaReuniao: null, horario: null },
        ], page: 1, pageSize: 200, total: 2,
      }); return;
    }
    if (path === "/pipeline" && method === "GET") {
      const items = people.filter((p) => p.etapa === url.searchParams.get("etapa"));
      await json(route, 200, paged(items, 1, 200)); return;
    }
    if (method !== "GET" && (path.startsWith("/contacts") || path.startsWith("/pipeline") || path === "/consolidacao/decisao")) {
      writes.push({ path, body: request.postDataJSON() });
    }
    if (path === "/contacts" && method === "POST") {
      const input = request.postDataJSON() as CreateContactInput;
      createAttempts++;
      if (createAttempts === 1) { await json(route, 409, { detail: "Conflito fictício. Revise o telefone e tente novamente." }); return; }
      const created = { ...person(100), ...input, tipo: input.tipo ?? "contato", nome: input.nome, telefone: input.telefone };
      people.push(created);
      await json(route, 200, { contact: created, deduped: false }); return;
    }
    if (/^\/contacts\/ux-person-\d+\/cell$/.test(path) && method === "POST") {
      const id = path.split("/")[2];
      const index = people.findIndex((p) => p.id === id);
      people[index] = { ...people[index]!, celulaId: request.postDataJSON().celulaId };
      await json(route, 200, people[index]); return;
    }
    if (/^\/contacts\/ux-person-\d+$/.test(path) && method === "GET") {
      await json(route, 200, people.find((p) => p.id === path.split("/")[2])); return;
    }
    if (path === "/pipeline" && method === "PUT") {
      const input = request.postDataJSON() as { pessoaId: string; etapa: string };
      const index = people.findIndex((p) => p.id === input.pessoaId);
      if (index >= 0) people[index] = { ...people[index]!, etapa: input.etapa };
      await json(route, 200, { status: "synthetic-only" }); return;
    }
    if (path === "/consolidacao/decisao" && method === "POST") {
      decisionAttempts++;
      if (decisionAttempts === 1) { await json(route, 409, { detail: "Decisão fictícia recusada. Revise e tente novamente." }); return; }
      await json(route, 200, { status: "synthetic-only", consolidacaoId: CONSOLIDATION_ID, etapa: "consolidar", prazoConexao: null, responsavel: ACTOR_ID }); return;
    }
    if (path === "/pipeline/advance-stage" && method === "POST") {
      const input = request.postDataJSON() as { consolidacaoId: string; etapa: string | null; concluir: boolean };
      stageAttempts++;
      if (stageAttempts === 1) { await json(route, 409, { detail: { message: "Etapa fictícia recusada. O registro foi preservado.", etapasPendentes: ["fonovisita"] } }); return; }
      if (input.concluir) people[50] = { ...people[50]!, acompanhamento: "consolidado", subetapa: "consolidado" };
      await json(route, 200, { status: "synthetic-only", consolidacaoId: CONSOLIDATION_ID, progresso: 100, concluida: input.concluir, etapasPendentes: [] }); return;
    }
    await route.fallback();
  });
  return { reads, writes };
}

function expectSafety(safety: BrowserSafety, expected409 = false) {
  expect(safety.externalRequests).toEqual([]);
  expect(safety.pageErrors).toEqual([]);
  const expected = /^Failed to load resource: the server responded with a status of 409\b/;
  expect(safety.consoleErrors.filter((error) => !(expected409 && expected.test(error)))).toEqual([]);
}

async function expectFits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
  const screen = page.locator(".people-ux");
  expect(await screen.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBeTruthy();
}

test.beforeEach(async ({ request }) => { await resetHarness(request); });

for (const width of [390, 768, 1024, 1440]) {
  test(`Pessoas mantém filtro e página ao voltar do detalhe em ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const safety = await armBrowserSafety(page);
    const fixture = await peopleFixture(page);
    await loginThroughUi(page);
    await page.goto("/gestao#contatos");
    await expect(page.getByRole("heading", { name: "Pessoas", level: 2, exact: true })).toBeVisible();
    const filter = page.getByLabel("Filtrar pessoas");
    await filter.selectOption("visitante");
    await expect(page.getByRole("status").filter({ hasText: "2 pessoas neste filtro" })).toBeVisible();
    const open = page.getByRole("button", { name: "Abrir pessoa: Marina Laboratório", exact: true });
    await open.focus();
    await page.keyboard.press("Enter");
    const detail = page.getByRole("region", { name: "Detalhes de Marina Laboratório" });
    await expect(detail).toBeVisible();
    await expect(detail).toBeFocused();
    await expect(detail.getByText("Nenhuma célula vinculada", { exact: true })).toBeVisible();
    await expect(detail.getByText("550000000001", { exact: true })).toBeVisible();
    const contactAndJourney = detail.locator("details").filter({ hasText: "Contato e percurso" });
    await contactAndJourney.locator("summary").click();
    await expect(contactAndJourney.getByText("marina@example.test", { exact: true })).toBeVisible();
    await expect(contactAndJourney.locator("dl > div").filter({ has: page.locator("dt").filter({ hasText: /^Presenças em célula$/ }) }).locator("dd")).toHaveText("0");
    await expect(contactAndJourney.locator("dl > div").filter({ has: page.locator("dt").filter({ hasText: /^Decisão por Jesus$/ }) }).locator("dd")).toHaveText("Não");
    await page.screenshot({ path: testInfo.outputPath(`pessoa-detalhe-${width}.png`), fullPage: true });
    await detail.getByRole("button", { name: "Voltar à lista de pessoas" }).click();
    await expect(filter).toHaveValue("visitante");
    await expect(open).toBeFocused();
    await filter.selectOption("all");
    await page.getByRole("button", { name: "Próxima", exact: true }).click();
    await expect(page.getByText("Página 2 de 2", { exact: false })).toBeVisible();
    await page.getByRole("button", { name: "Abrir pessoa: Rafael Laboratório", exact: true }).click();
    await page.getByRole("button", { name: "Voltar à lista de pessoas" }).click();
    await expect(page.getByText("Página 2 de 2", { exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: "Abrir pessoa: Rafael Laboratório", exact: true })).toBeFocused();
    expect(fixture.reads.at(-1)).toEqual({ page: 2, pageSize: 50, view: "all" });
    await expectFits(page);
    await page.screenshot({ path: testInfo.outputPath(`pessoas-${width}.png`), fullPage: true });

    await page.getByRole("button", { name: "Cadastrar pessoa", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Novo contato", exact: true });
    await dialog.getByLabel("Nome", { exact: true }).fill("Pessoa Nova Laboratório");
    await dialog.getByLabel("Telefone", { exact: true }).fill("5500000000100");
    await page.keyboard.press("Escape");
    await expect(dialog.getByRole("alert")).toContainText("Descartar alterações não salvas?");
    await expect(dialog.getByRole("button", { name: "Salvar contato", exact: true, includeHidden: true })).toBeDisabled();
    await dialog.getByLabel("Nome", { exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("alert")).toContainText("Descartar alterações não salvas?");
    expect(fixture.writes).toEqual([]);
    await dialog.getByRole("button", { name: "Continuar editando" }).click();
    await expect(dialog.getByLabel("Nome", { exact: true })).toHaveValue("Pessoa Nova Laboratório");
    await dialog.getByRole("button", { name: "Salvar contato", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("Conflito fictício");
    await expect(dialog.getByLabel("Telefone", { exact: true })).toHaveValue("5500000000100");
    await page.screenshot({ path: testInfo.outputPath(`pessoa-cadastro-erro-${width}.png`), fullPage: true });
    await dialog.getByRole("button", { name: "Salvar contato", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("region", { name: "Detalhes de Pessoa Nova Laboratório" })).toBeVisible();
    expect(fixture.writes.filter((item) => item.path === "/contacts").map((item) => item.body)).toEqual([
      { nome: "Pessoa Nova Laboratório", telefone: "5500000000100", email: null, genero: null, tipo: "contato" },
      { nome: "Pessoa Nova Laboratório", telefone: "5500000000100", email: null, genero: null, tipo: "contato" },
    ]);
    await attachJson(testInfo, "people-contracts", fixture);
    expectSafety(safety, true);
  });
}

for (const width of [390, 1440]) {
  test(`Ganhar explicita vínculo e avanço autorizado em ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const safety = await armBrowserSafety(page);
    const fixture = await peopleFixture(page);
    await loginThroughUi(page);
    await page.goto("/#ganhar");
    const marina = page.locator(".people-table tbody tr").filter({ hasText: "Marina Laboratório" });
    await marina.getByRole("button", { name: "Vincular célula", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "Conectar à célula", exact: true });
    await expect(picker.getByRole("button", { name: /Célula Inativa Laboratório/ })).toBeDisabled();
    await picker.getByRole("button", { name: /^Célula Laboratório/ }).click();
    await expect(picker).toBeVisible();
    expect(fixture.writes.filter((item) => item.path.endsWith("/cell"))).toEqual([]);
    await expect(picker).toContainText("Ao confirmar, o acompanhamento será marcado como consolidado");
    await picker.getByRole("button", { name: "Confirmar vínculo", exact: true }).click();
    await expect(picker).toBeHidden();
    await expect(marina.getByText("Em acompanhamento", { exact: true })).toBeVisible();
    expect(fixture.writes.find((item) => item.path.endsWith("/cell"))?.body).toEqual({ celulaId: CELL_ID });
    await page.getByRole("button", { name: /^Visitantes/ }).click();
    const joao = page.locator(".people-table tbody tr").filter({ hasText: "João Laboratório" });
    await expect(joao.getByText("Critério para Consolidar atendido", { exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`ganhar-${width}.png`), fullPage: true });
    await joao.getByRole("button", { name: "Avançar para Consolidar", exact: true }).click();
    await expect(joao).toHaveCount(0);
    expect(fixture.writes.find((item) => item.path === "/pipeline")?.body).toEqual({ pessoaId: "ux-person-2", etapa: "consolidar", subetapa: null });
    await expectFits(page);
    expectSafety(safety);
  });

  test(`Consolidação preserva decisão e etapa recusadas em ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const safety = await armBrowserSafety(page);
    const fixture = await peopleFixture(page);
    await loginThroughUi(page);
    await page.goto("/#consolidar");
    await expect(page.getByText("Próxima etapa: Fonovisita", { exact: true })).toBeVisible();
    await expectFits(page);
    await page.screenshot({ path: testInfo.outputPath(`consolidar-${width}.png`), fullPage: true });
    await page.getByRole("button", { name: "Ver progresso de Rafael Laboratório", exact: true }).click();
    let track = page.getByRole("dialog", { name: "Trilha de consolidação", exact: true });
    await expect(track.getByRole("button", { name: "Confirmar: Fonovisita", exact: true })).toBeDisabled();
    expect(fixture.writes).toEqual([]);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Lançar decisão", exact: true }).click();
    const decision = page.getByRole("dialog", { name: "Lançar decisão por Jesus", exact: true });
    await decision.getByRole("searchbox", {name:"Buscar pessoa",exact:true}).fill("Rafael");
    await decision.getByRole("button", {name:/^Rafael Laboratório/}).click();
    await decision.getByRole("button", {name:/^Célula Laboratório/}).click();
    await decision.getByRole("button", { name: "Lançar decisão", exact: true }).click();
    await expect(decision.getByRole("alert")).toContainText("Decisão fictícia recusada");
    await expect(decision.getByText("Rafael Laboratório", {exact:true})).toBeVisible();
    await expect(decision.getByText("Célula Laboratório", {exact:true})).toBeVisible();
    await decision.getByRole("button", { name: "Lançar decisão", exact: true }).click();
    await expect(decision).toBeHidden();
    await page.evaluate(() => { window.location.hash = "consol-individual"; });
    await expect(page.getByRole("heading", { name: "Consolidação individual", exact: true })).toBeVisible();
    await expectFits(page);
    await page.screenshot({ path: testInfo.outputPath(`consolidacao-individual-${width}.png`), fullPage: true });
    await page.getByRole("button", { name: "Abrir trilha de Rafael Laboratório", exact: true }).click();
    track = page.getByRole("dialog", { name: "Trilha de consolidação", exact: true });
    const confirm = track.getByRole("button", { name: "Confirmar: Fonovisita", exact: true });
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(track.getByRole("alert")).toContainText("Etapa fictícia recusada");
    await expect(track.getByText("2 / 3", { exact: true })).toBeVisible();
    await expect(track.getByRole("button", { name: "Concluir consolidação", exact: true })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`consolidacao-etapa-erro-${width}.png`), fullPage: true });
    await confirm.click();
    await expect(track.getByRole("button", { name: "Concluir consolidação", exact: true })).toBeEnabled();
    await expect(track.getByText("3 / 3", { exact: true })).toBeVisible();
    await track.getByRole("button", { name: "Concluir consolidação", exact: true }).click();
    await expect(track.getByText(
      HIDDEN_FEATURES.universidadeVida
        ? "Consolidação concluída no registro."
        : "Consolidação concluída no registro. A gestão de turmas da Universidade da Vida ainda está indisponível.",
      { exact: true },
    )).toBeVisible();
    await expect(track.getByRole("button", { name: "Concluir consolidação", exact: true })).toBeDisabled();
    await expect(track.getByRole("alert")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`consolidacao-concluida-${width}.png`), fullPage: true });
    await page.keyboard.press("Escape");
    await expect(track).toBeHidden();
    const stages = fixture.writes.filter((item) => item.path === "/pipeline/advance-stage");
    expect(stages.map((item) => item.body)).toEqual([
      { consolidacaoId: CONSOLIDATION_ID, etapa: "fonovisita", concluir: false },
      { consolidacaoId: CONSOLIDATION_ID, etapa: "fonovisita", concluir: false },
      { consolidacaoId: CONSOLIDATION_ID, etapa: null, concluir: true },
    ]);
    await attachJson(testInfo, "consolidation-contracts", fixture);
    expectSafety(safety, true);
  });
}

for (const width of [390, 1440]) {
  test(`ficha sem as sugestões de visita escondidas, e sem consultar em ${width}px`, async ({ page, request }) => {
    test.skip(!HIDDEN_FEATURES.sugestoesPorVisita, "As sugestões por visita voltaram ao painel.");
    await page.setViewportSize({ width, height: 1000 });
    const safety = await armBrowserSafety(page);
    await peopleFixture(page);
    await loginThroughUi(page);
    await page.goto("/gestao#contatos");
    await page.getByRole("button", { name: "Abrir pessoa: Marina Laboratório", exact: true }).click();
    const ficha = page.getByRole("region", { name: "Detalhes de Marina Laboratório" });
    await expect(ficha.getByRole("button", { name: "Vincular célula", exact: true })).toBeVisible();
    await expect(ficha.getByRole("region", { name: "Avaliação de aptidão à liderança", exact: true })).toBeVisible();
    await expect(ficha.getByText("Sugestões de vínculo por visita")).toHaveCount(0);
    expect((await harnessRequests(request)).some((entry) => entry.path.endsWith("/visit-cell-suggestion"))).toBe(false);
    expectSafety(safety);
  });

  test(`Pessoa confirma sugestão de visita em etapa separada em ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const safety = await armBrowserSafety(page);
    await showHiddenFeatures(page);
    await peopleFixture(page);
    const evidence = {
      pessoa_id: "ux-person-1", pessoa_nome: "Marina Laboratório",
      evento_id: "00000000-0000-4000-8000-000000000099", celula_id: CELL_ID,
      celula_nome: "Célula Laboratório", data_ocorrencia: "2026-10-16T22:30:00Z",
      revision: "a".repeat(64), blocked_reason: null, already_linked: false,
    };
    const confirmations: unknown[] = [];
    let refreshReads = 0;
    await page.route(`${API_URL}/contacts/ux-person-1/visit-cell-suggestion`, route => json(route, 200, evidence));
    await page.route(`${API_URL}/contacts/ux-person-1/visit-cell-suggestion/confirm`, async route => {
      confirmations.push(route.request().postDataJSON());
      await json(route, 200, {confirmed: true, pessoa_id: evidence.pessoa_id, celula_id: CELL_ID});
    });
    await page.route(`${API_URL}/contacts/ux-person-1`, async route => {
      if (confirmations.length && refreshReads++ === 0) {
        await json(route, 503, {detail: "Leitura sintética temporariamente indisponível."}); return;
      }
      await json(route, 200, {
        ...person(1), nome: evidence.pessoa_nome,
        celulaId: confirmations.length ? CELL_ID : null,
        acompanhamento: confirmations.length ? "consolidado" : null,
      });
    });
    await loginThroughUi(page);
    await page.goto("/gestao#contatos");
    await page.getByRole("button", {name: "Abrir pessoa: Marina Laboratório", exact: true}).click();
    const suggestions = page.getByRole("region", {name: "Sugestões de vínculo por visita"});
    await expect(suggestions).toContainText("Primeira visita comprovada");
    expect(confirmations).toEqual([]);
    await suggestions.getByRole("button", {name: "Revisar vínculo"}).click();
    const dialog = page.getByRole("dialog", {name: "Confirmar vínculo", exact: true});
    await expect(dialog).toContainText("Ao confirmar, o acompanhamento será marcado como consolidado");
    expect(confirmations).toEqual([]);
    await dialog.getByRole("button", {name: "Confirmar vínculo", exact: true}).click();
    await expect(dialog).toBeHidden();
    await expect(suggestions).toContainText("Vínculo confirmado");
    await expect(suggestions).toContainText("O vínculo foi confirmado, mas não foi possível atualizar o cadastro");
    await suggestions.getByRole("button", {name: "Atualizar cadastro", exact: true}).click();
    await expect(suggestions.getByRole("button", {name: "Atualizar cadastro", exact: true})).toHaveCount(0);
    await expect(page.getByRole("region", {name: "Detalhes de Marina Laboratório"}).locator(".detail-list").getByText("Célula Laboratório", {exact: true})).toBeVisible();
    expect(confirmations).toEqual([{evento_id: evidence.evento_id, celula_id: CELL_ID, revision: evidence.revision}]);
    const expected503 = /^Failed to load resource: the server responded with a status of 503\b/;
    expect(safety.consoleErrors.filter(error => expected503.test(error))).toHaveLength(1);
    expectSafety({...safety, consoleErrors: safety.consoleErrors.filter(error => !expected503.test(error))});
  });
}


test("Coordenação registra decisão pastoral motivada e consulta o histórico no cadastro (contrato v1 futuro)", async ({ page }) => {
  await page.addInitScript(() => { window.__E2E_HIDDEN_FEATURES__ = { universidadeVida: false, capacitacaoDestino: false }; });
  const safety = await armBrowserSafety(page);
  const fixture = await peopleFixture(page);
  await loginThroughUi(page);
  await page.goto("/gestao#contatos");
  await page.getByRole("button", { name: "Abrir pessoa: Marina Laboratório", exact: true }).click();
  const panel = page.getByRole("region", { name: "Avaliação de aptidão à liderança", exact: true });
  await expect(panel.getByText("UV: não informada", { exact: true })).toBeVisible();
  await expect(panel.getByLabel("Decisão", { exact: true })).toHaveValue("nao_apto");
  await panel.getByLabel("Motivo obrigatório").fill("Revisão sintética: formação ainda pendente");
  expect(fixture.writes).toEqual([]);
  await panel.getByRole("button", { name: "Registrar decisão", exact: true }).click();
  await expect(panel.getByRole("status")).toContainText("Decisão registrada");
  await panel.locator("summary").click();
  await expect(panel.getByText("Revisão sintética: formação ainda pendente", { exact: true })).toBeVisible();
  expect(fixture.writes).toHaveLength(1);
  expect(fixture.writes[0]).toMatchObject({ path: "/enviar/pessoas/ux-person-1/avaliacoes", body: { decisao: "nao_apto", origem: "avaliacao", motivo: "Revisão sintética: formação ainda pendente" } });
  expectSafety(safety);
});

test("Reativar recebe o primeiro clique nas larguras do painel", async ({ page }, testInfo) => {
  await peopleFixture(page);
  await loginThroughUi(page);
  await page.goto("/gestao#contatos");
  await page.getByLabel("Filtrar pessoas").selectOption("arquivadas");
  const reactivate = page.getByRole("button", { name: "Reativar", exact: true });
  for (const width of [360, 390, 768, 1024, 1025, 1110, 1280, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await reactivate.click({ timeout: 3000 });
    const dialog = page.getByRole("dialog", { name: "Reativar pessoa" });
    await expect(dialog).toBeVisible();
    if (width === 390 || width === 1280)
      await page.screenshot({ path: testInfo.outputPath(`reativar-${width}.png`), fullPage: true });
    await dialog.getByRole("button", { name: "Cancelar" }).click();
  }
});

test("Cadastro da igreja e aceite da fonovisita mantêm o conteúdo dentro da tela", async ({ page }, testInfo) => {
  await peopleFixture(page);
  await page.route(`${API_URL}/consolidacao/convites`, (route) => json(route, 200, {
    items: [{
      id: CONSOLIDATION_ID, pessoaId: "ux-person-51", pessoaNome: "Rafael Laboratório",
      responsavelId: null, convite: null, etapasConfirmadas: [], tiposNecessarios: [],
      prazoConexao: null,
    }],
    nextCursor: null,
  }));
  await loginThroughUi(page);
  for (const { url, selector, name } of [
    { url: "/gestao/#cadastro-igreja", selector: ".church-registration form", name: "cadastro-igreja" },
    { url: "/#consolidar", selector: 'section[aria-label="Aceite da fonovisita"]', name: "aceite-fonovisita" },
  ]) {
    await page.goto(url);
    const card = page.locator(selector).first();
    await expect(card).toBeVisible();
    for (const width of [360, 390, 768, 1024, 1025, 1110, 1280, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      await expect.poll(() => card.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      if (width === 390 || width === 1280)
        await card.screenshot({ path: testInfo.outputPath(`${name}-${width}.png`) });
    }
  }
});

for (const width of [390, 1280]) {
test(`Reativar distingue a ficha reativada em outra sessão de um telefone em uso em ${width}px`, async ({ page, browser }, testInfo) => {
  await page.setViewportSize({ width, height: 900 });
  const secondContext = await browser.newContext({ baseURL: APP_URL });
  const secondPage = await secondContext.newPage();
  const archived = { ...person(99), nome: "Pessoa Arquivada Laboratório", arquivada: true };
  const phoneConflict = "Não é possível reativar: já existe uma pessoa ativa com este telefone nesta igreja.";
  let posts = 0;
  let phoneInUse = true;
  try {
    for (const session of [page, secondPage]) {
      await peopleFixture(session);
      await session.route(`${API_URL}/contacts**`, async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() === "GET" && url.pathname === "/contacts" && url.searchParams.get("view") === "arquivadas") {
          const items = archived.arquivada ? [archived] : [];
          return json(route, 200, { items, total: items.length, page: 1, pageSize: 50 });
        }
        if (request.method() !== "POST" || url.pathname !== `/contacts/${archived.id}/unarchive`) return route.fallback();
        posts++;
        if (!archived.arquivada) return json(route, 409, { detail: "Pessoa não está arquivada" });
        if (phoneInUse) return json(route, 409, { detail: phoneConflict });
        archived.arquivada = false;
        await json(route, 200, { pessoa_id: archived.id, arquivada: false, reativada_por: ACTOR_ID });
      });
      await loginThroughUi(session);
      await session.goto("/gestao#contatos");
      await session.getByLabel("Filtrar pessoas").selectOption("arquivadas");
      await session.getByRole("button", { name: "Reativar", exact: true }).click();
    }
    const firstDialog = page.getByRole("dialog", { name: "Reativar pessoa" });
    const secondDialog = secondPage.getByRole("dialog", { name: "Reativar pessoa" });
    await firstDialog.getByRole("button", { name: "Reativar", exact: true }).click();
    await expect(firstDialog.getByRole("alert")).toContainText(phoneConflict);
    expect(posts).toBe(1);

    phoneInUse = false;
    await secondDialog.getByRole("button", { name: "Reativar", exact: true }).click();
    await expect(secondDialog).toBeHidden();
    await firstDialog.getByRole("button", { name: "Reativar", exact: true }).click();
    await expect(firstDialog).toBeHidden();
    await expect(page.getByText("O cadastro de Pessoa Arquivada Laboratório já estava ativo.")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`contatos-${width}.png`) });
    await expect(page.getByRole("button", { name: "Reativar", exact: true })).toHaveCount(0);
    expect(posts).toBe(3);
  } finally {
    await secondContext.close();
  }
});

}
