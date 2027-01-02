import { expect, test, type Locator, type Page } from "@playwright/test";

import type { CellSummary, Reuniao, NextMeetingBody, CellMember } from "../src/lib/cells-api";
import type { ReportOut } from "../src/lib/cell-meetings-api";
import type { CentralDashboard } from "../src/lib/cell-central-api";
import type { EventItem } from "../src/lib/events-api";
import type { TreeNode } from "../src/lib/g12-api";
import { currentIsoWeekInSaoPaulo, type ReportItem } from "../src/lib/reports-api";
import type { MeResult } from "../src/lib/api";
import type { Contact, ContactDetail } from "../src/lib/contacts-api";
import type { Page as ApiPage, TeamMember } from "../src/lib/dashboard-api";
import type { PermissionMatrix } from "../src/lib/permissions";
import { API_URL, APP_URL, E2E_USER, LOCAL_TOKEN, armBrowserSafety, expectCleanBrowser, loginThroughUi, resetHarness, showHiddenFeatures } from "./support/helpers";

const cell: CellSummary = { id: "ops-cell-A", nome: "Célula de exemplo com nome longo para encontrar e acompanhar", liderId: "ops-leader", diaReuniao: "Quarta-feira", horario: "19:30", coberturaEspiritual: "Cobertura de exemplo", ativo: true };
const otherCell: CellSummary = { ...cell, id: "ops-cell-B", nome: "Célula de exemplo B" };
const members: CellMember[] = [{ pessoa_id: "ops-person-1", nome: "Pessoa de exemplo com nome composto", ativo: true }];
const meetings: Reuniao[] = [
  { id: "ops-meeting-A", celulaId: cell.id, data: "2026-09-30", hora: "19:30", tema: "Tema de exemplo A", status: "planejada" },
  { id: "ops-meeting-B", celulaId: cell.id, data: "2026-09-23", hora: "19:30", tema: "Tema de exemplo B", status: "realizada" },
];
const meeting: NextMeetingBody = { id: meetings[0]!.id, celula_id: cell.id, data: meetings[0]!.data, hora: "19:30", local: "Local fictício", tema: meetings[0]!.tema, minha_presenca: "nao_confirmou" };
const tree: TreeNode[] = [{ id: "ops-root", nome: "Liderança de exemplo", tipo: "pastor", children: [{ id: "ops-branch", nome: "Responsável de exemplo com nome longo", tipo: "membro", children: [{ id: "ops-leaf", nome: "Pessoa da descendência", tipo: "membro", children: [] }] }] }];
const dashboard: CentralDashboard = { relatorios_pendentes: 0, solicitacoes_aguardando: 0, celulas_com_alerta: 0, multiplicacoes_pendentes: 1, avisos_recentes: 0, materiais_recentes: 0 };
const initialEvent: Omit<EventItem, "data"> = { id: "ops-event", titulo: "Evento de exemplo aguardando confirmação", hora: "19:00", descricao: "Detalhes fictícios para a revisão", googleEventId: "ops-google", sincronizado: true, status: "a_confirmar", origem: "google", tipo: "reuniao" };

/** Inteiro na tela, sem o teste rolar, e sem nada por cima (a barra de baixo do celular, por exemplo). */
async function expectInSight(target: Locator) {
  await expect(target).toBeInViewport({ ratio: 0.99 });
  await expect.poll(() => target.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return [box.top + 2, box.bottom - 2].every((y) => {
      const top = document.elementFromPoint(box.left + box.width / 2, y);
      return top !== null && (element.contains(top) || top.contains(element));
    });
  })).toBe(true);
}

function pageOf<T>(items: T[]): ApiPage<T> { return { items, page: 1, pageSize: 200, total: items.length }; }

const permissions: PermissionMatrix = {
  lider_celula: ["dashboard", "minha-celula", "calendario", "enviar"],
  membro: ["dashboard", "minha-celula", "calendario"],
};

async function fixtures(page: Page) {
  const now = new Date(await page.evaluate(() => Date.now()));
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo" }).format(now);
  const currentWeek = currentIsoWeekInSaoPaulo(now);
  const pendingReport: ReportItem = { id: "ops-meeting-B", celulaId: cell.id, celulaNome: cell.nome, semana: currentWeek, status: "pendente", dataReuniao: today, presentes: null, visitantes: null, decisoes: null, oferta: null, observacoes: null };
  const writes: Array<{ path: string; body: unknown }> = [];
  const reportQueries: string[] = [];
  const reports = new Map<string, ReportOut>(meetings.map((item) => [item.id, { meeting_id: item.id, data: item.data, tema: item.tema, relatorio_status: "rascunho", oferta_valor: null, observacoes: null, presencas: [], visitantes: [], records: [] }]));
  let event: EventItem = { ...initialEvent, data: today };
  const controls = { leader: false, pastorLeader: false, member: false, failReports: false, failEnviar: false };
  await page.route(`${API_URL}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    let data: unknown;
    let status = 200;
    if (method === "OPTIONS") {
      await route.fulfill({ status: 204, headers: { "Access-Control-Allow-Origin": APP_URL, "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS" } });
      return;
    }
    if (path === "/auth/me" && (controls.leader || controls.member)) data = { appUserId: "00000000-0000-4000-8000-000000000001", churchId: "00000000-0000-4000-8000-000000000002", email: "admin.e2e@example.test", nome: controls.leader ? "Líder de exemplo" : "Membro de exemplo", chatNome: controls.leader ? "Líder" : "Membro", roles: controls.pastorLeader ? ["pastor", "lider_celula"] : [controls.leader ? "lider_celula" : "membro"], isOwner: false, igrejaNome: "Igreja Laboratório", igrejaLogoUrl: null } satisfies MeResult;
    else if (method === "GET" && path === "/roles/permissions") data = { matriz: permissions };
    else if (method === "GET" && path === "/contacts/lookup") data = { items: [{ id: "pessoa-ficticia", nome: "Pessoa fictícia" }], total: 1, page: 1, pageSize: 25 };
    else if (method === "GET" && path === "/cells/lookup") data = { items: [{ id: cell.id, nome: cell.nome }], total: 1, page: 1, pageSize: 25 };
    else if (method === "GET" && path === "/contacts") data = pageOf<Contact>([{id:"ops-leader",nome:"Líder sintético de exemplo",telefone:"5500000000000",email:null,genero:null,tipo:"membro",etapa:"discipular",subetapa:null,acompanhamento:null,semInteresse:false,semInteresseMotivo:null,presencasCelula:0,aceitouJesus:false,celulaId:null,liderId:null,aptoLider:true,liderDeCelula:true}]);
    else if (method === "GET" && path === "/contacts/ops-leader") data = {id:"ops-leader",nome:"Líder sintético de exemplo",telefone:"5500000000000",email:null,genero:null,tipo:"membro",etapa:"discipular",subetapa:null,acompanhamento:null,semInteresse:false,semInteresseMotivo:null,presencasCelula:0,aceitouJesus:false,celulaId:null,liderId:null,aptoLider:true,liderDeCelula:true,faixaEtaria:null,endereco:null,celulaNome:null,liderNome:null,arquivada:false,consentimento:false,optout:false,origem:null,primeiroContato:null,criadoEm:null} satisfies ContactDetail;
    else if (method === "GET" && path === "/team") data = pageOf<TeamMember>([]);
    else if (method === "GET" && path === "/cells") {
      const query = (url.searchParams.get("q") ?? "").trim().toLocaleLowerCase("pt-BR");
      data = pageOf([cell, otherCell].filter(item => item.nome.toLocaleLowerCase("pt-BR").includes(query)));
    }
    else if (method === "GET" && path === "/cells/me/leading") data = [{ id: cell.id, nome: cell.nome }];
    else if (method === "GET" && path === "/cells/me/next-meeting") data = { meeting };
    else if (method === "GET" && path === "/cells/me/history") data = { items: [{ data: "2026-09-23", tema: "Histórico de exemplo", minha_presenca: "participou", meus_visitantes_indicados: [] }], page: 1, page_size: 20, total: 1 };
    else if (method === "GET" && path === "/cells/me/notices") data = [];
    else if (method === "GET" && (path === `/cells/${cell.id}` || path === `/cells/${otherCell.id}`)) data = { ...(path.endsWith(otherCell.id) ? otherCell : cell), alerts: [] };
    else if (method === "GET" && path === `/cells/${cell.id}/members`) data = { members };
    else if (method === "GET" && path === `/cells/${cell.id}/membros`) data = [];
    else if (method === "GET" && path === `/cells/${cell.id}/reunioes`) data = meetings;
    else if (method === "GET" && path === "/descendencias") data = tree;
    else if (method === "GET" && path === "/cell-central/dashboard") data = dashboard;
    else if (method === "GET" && path === "/cell-central/pending-reports") data = { items: [], page: 1, page_size: 20 };
    else if (method === "GET" && path === "/cell-central/health") data = { cells: [] };
    else if (method === "GET" && ["/cell-requests", "/cell-materials", "/cell-notices"].includes(path)) data = pageOf([]);
    else if (method === "GET" && path === "/enviar/pedidos-lideranca/capacidade") data = { solicitar: true, aprovar: !controls.leader };
    else if (method === "GET" && path === "/enviar/pedidos-lideranca/meus") data = pageOf([]);
    // Contrato futuro de /enviar (200). O backend publicado responde 404: ver cap58b-enviar-indisponivel.spec.ts (opt-in).
    else if (method === "GET" && ["/enviar/pessoas", "/enviar/historico"].includes(path)) data = { items: [], total: 0, page: 1, page_size: 25 };
    else if (method === "GET" && path === "/multiplicacoes") {
      if (controls.failEnviar) { status = 500; data = { detail: "Falha fictícia ao carregar multiplicações." }; }
      else data = { pendentes: [{ id: "ops-mult", celula_id: cell.id, solicitante_id: null, tipo: "multiplicacao", status: "aguardando", payload_proposto: { nome_nova_celula: "Nova célula de exemplo" }, created_at: "2026-09-29T12:00:00Z" }], registradas: [] };
    }
    else if (method === "GET" && path === "/events") data = pageOf([event]);
    else if (method === "GET" && path === "/reports") {
      reportQueries.push(url.search);
      if (controls.failReports) { status = 500; data = { detail: "Falha fictícia ao carregar relatórios." }; }
      else {
        const semana = url.searchParams.get("semana") ?? currentWeek;
        const dataReuniao = semana === pendingReport.semana ? today
          : new Date(Date.parse(today) - 7 * 86_400_000).toISOString().slice(0, 10);
        const pending = { ...pendingReport, semana, dataReuniao };
        data = pageOf([pending, { ...pending, id: "ops-received", status: "recebido", presentes: 1, visitantes: 0, decisoes: 0, oferta: 0 }]);
      }
    }
    else if (method === "GET" && path === "/reports/weekly-coverage") {
      data = { semana: url.searchParams.get("semana"), sem_reuniao: [], reunioes: [] };
    }
    else {
      const reportMatch = path.match(/^\/cell-meetings\/(ops-meeting-[AB])\/report$/);
      const attendanceMatch = path.match(/^\/cell-meetings\/(ops-meeting-[AB])\/attendance$/);
      const submitMatch = path.match(/^\/cell-meetings\/(ops-meeting-[AB])\/report\/submit$/);
      if (method === "GET" && reportMatch) data = reports.get(reportMatch[1]!);
      else if (method === "GET" && /^\/cell-meetings\/ops-meeting-[AB]\/visitor-expectations$/.test(path)) data = { expectations: [] };
      else if (method === "GET" && /^\/cell-meetings\/ops-meeting-[AB]\/visitor-people$/.test(path)) data = { items: [], page: 1, pageSize: 20, total: 0 };
      else if (method === "PUT" && attendanceMatch) {
        const body = request.postDataJSON() as { presencas: Array<{ pessoa_id: string; compareceu: boolean }> };
        writes.push({ path, body });
        const report = reports.get(attendanceMatch[1]!)!;
        report.presencas = body.presencas.map((item) => ({ pessoa_id: item.pessoa_id, estado: item.compareceu ? "compareceu" : "faltou", origem: "lider" }));
        data = { meeting_id: report.meeting_id, presencas: body.presencas };
      } else if (method === "POST" && submitMatch) {
        writes.push({ path, body: null });
        reports.get(submitMatch[1]!)!.relatorio_status = "enviado";
        data = { meeting_id: submitMatch[1], relatorio_status: "enviado" };
      } else if (method === "POST" && path === `/cell-meetings/${meeting.id}/attendance/confirm`) {
        writes.push({ path, body: null });
        data = { reuniao_id: meeting.id, minha_presenca: "confirmou" };
      } else if (method === "POST" && path === `/events/${event.id}/confirm`) {
        writes.push({ path, body: request.postData() ? request.postDataJSON() : null });
        event = { ...event, status: "confirmado" };
        data = event;
      } else { await route.fallback(); return; }
    }
    await route.fulfill({ status, headers: { "Access-Control-Allow-Origin": APP_URL, "Cache-Control": "no-store" }, contentType: "application/json", body: JSON.stringify(data) });
  });
  // Reinicia o cache local aquecido pelo dashboard com as rotas fictícias instaladas.
  await page.reload();
  return { controls, writes, reportQueries };
}

test.beforeEach(async ({ page, request }) => {
  await page.clock.setFixedTime(new Date());
  await resetHarness(request);
});

test("uma resposta atrasada da célula anterior não substitui a seleção atual", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const safety = await armBrowserSafety(page);
  await loginThroughUi(page);
  await fixtures(page);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`${API_URL}/cells/${cell.id}`, async (route) => {
    await pending;
    await route.fulfill({ status: 200, headers: { "Access-Control-Allow-Origin": APP_URL }, contentType: "application/json", body: JSON.stringify({ ...cell, alerts: [] }) });
  });
  try {
    await page.goto("/#celulas");
    await page.getByRole("button", { name: `Abrir célula ${cell.nome}`, exact: true }).click();
    await page.getByRole("button", { name: `Abrir célula ${otherCell.nome}`, exact: true }).click();
    await expect(page.locator(".dash-side h3")).toHaveText(otherCell.nome);
    const response = page.waitForResponse(`${API_URL}/cells/${cell.id}`);
    release();
    await (await response).finished();
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.locator(".dash-side h3")).toHaveText(otherCell.nome);
    expectCleanBrowser(safety);
  } finally { release(); }
});

for (const width of [390, 1440]) {
  test(`células permite localizar, abrir e voltar à lista em ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);
    await fixtures(page);
    await page.goto("/#celulas");
    const search = page.getByRole("searchbox", { name: "Buscar célula ou líder" });
    await search.fill("nome longo");
    const trigger = page.getByRole("button", { name: `Abrir célula ${cell.nome}`, exact: true });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".dash-side h3")).toHaveText(cell.nome);
    await page.getByRole("button", { name: "Voltar à lista de células", exact: true }).click();
    await expect(search).toHaveValue("nome longo");
    await expect(trigger).toBeFocused();
    await search.fill("sem correspondência");
    await expect(page.getByText("Nenhuma célula corresponde à busca.")).toBeVisible();
    await page.getByRole("button", { name: "Limpar busca", exact: true }).click();
    await expect(page.getByRole("button", { name: `Abrir célula ${otherCell.nome}`, exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    await page.screenshot({ path: testInfo.outputPath(`celulas-${width}.png`), fullPage: true });
    expectCleanBrowser(safety);
  });

  test(`rede G12 abre a descendência e retorna pelo caminho em ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);
    await fixtures(page);
    await page.goto("/#g12");
    const branch = page.getByRole("button", { name: "Abrir descendência de Responsável de exemplo com nome longo", exact: true });
    await branch.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("navigation", { name: "Descendência atual" })).toBeFocused();
    await expect(page.getByRole("button", { name: "Pessoa da descendência, sem liderados", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Liderança de exemplo", exact: true }).click();
    await expect(branch).toBeVisible();
    await page.getByRole("button", { name: "Indicadores", exact: true }).click();
    await expect(page.getByRole("button", { name: "Indicadores", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("table")).toBeVisible();
    await page.emulateMedia({ reducedMotion: "reduce" });
    const motion = await page.locator(".ops-v2").evaluate((el) => getComputedStyle(el).animationDuration.split(",").map(parseFloat));
    expect(Math.max(...motion)).toBeLessThanOrEqual(0.001);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    await page.screenshot({ path: testInfo.outputPath(`g12-${width}.png`), fullPage: true });
    expectCleanBrowser(safety);
  });

  test(`membro confirma presença na própria reunião e encontra histórico em ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);
    const fixture = await fixtures(page);
    fixture.controls.member = true;
    await page.goto("/#minha-celula");
    await page.reload();
    await expect(page.locator(".meeting-tema")).toContainText("Tema de exemplo A");
    const attendance = page.getByRole("button", { name: "Confirmar presença", exact: true });
    await attendance.click();
    await expect(page.locator(".meeting-actions button[aria-pressed='true']")).toBeVisible();
    expect(fixture.writes.map((item) => item.path)).toEqual([`/cell-meetings/${meeting.id}/attendance/confirm`]);
    await page.getByText("Meu histórico de reuniões", { exact: true }).click();
    await expect(page.getByText("Histórico de exemplo", { exact: true })).toBeVisible();
    expectCleanBrowser(safety);
  });

  test(`líder salva presença e envia apenas o relatório da reunião escolhida em ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);
    const fixture = await fixtures(page);
    fixture.controls.leader = true;
    await page.goto("/#minha-celula");
    await page.reload();
    await page.getByLabel("Reunião do relatório", { exact: true }).selectOption("ops-meeting-B");
    await expect(page.locator(".mc-report-head")).toContainText("Tema de exemplo B");
    const attendance = page.getByRole("checkbox", { name: `Presença de ${members[0]!.nome}`, exact: true });
    const attendanceLabel = attendance.locator("..");
    await attendanceLabel.scrollIntoViewIfNeeded();
    const target = await attendanceLabel.evaluate((label) => {
      const bounds = label.getBoundingClientRect();
      const center = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      const footer = document.querySelector('nav[aria-label="Navegação rápida"]')?.getBoundingClientRect();
      return {
        width: bounds.width,
        height: bounds.height,
        unobstructed: center !== null && label.contains(center),
        aboveFooter: !footer || footer.width === 0 || bounds.bottom <= footer.top,
      };
    });
    expect(target.width, "alvo de presença com largura mínima de 44px").toBeGreaterThanOrEqual(44);
    expect(target.height, "alvo de presença com altura mínima de 44px").toBeGreaterThanOrEqual(44);
    expect(target.unobstructed, "rodapé não deve bloquear o label de presença").toBe(true);
    expect(target.aboveFooter, "alvo inteiro de presença deve ficar acima do rodapé").toBe(true);
    if (width === 390) await attendanceLabel.click();
    else {
      await attendance.focus();
      await page.keyboard.press("Space");
    }
    await expect(attendance).toBeChecked();
    await page.getByRole("button", { name: "Salvar presença", exact: true }).click();
    await expect(page.getByText("Presença salva.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: /^Fechamento e envio/ }).click();
    await page.getByRole("button", { name: "Enviar relatório", exact: true }).click();
    await expect(page.getByText("Relatório enviado e bloqueado para edição.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Enviar relatório", exact: true })).toHaveCount(0);
    expect(fixture.writes).toEqual([
      { path: "/cell-meetings/ops-meeting-B/attendance", body: { presencas: [{ pessoa_id: members[0]!.pessoa_id, compareceu: true }] } },
      { path: "/cell-meetings/ops-meeting-B/report/submit", body: null },
    ]);
    expectCleanBrowser(safety);
  });

  test(`agenda distingue detalhe e confirmação sem notificar em ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);
    const fixture = await fixtures(page);
    await page.goto("/#calendario");
    await page.getByRole("tab", { name: /A confirmar/ }).click();
    const row = page.locator(".agenda-confirm-list .list-row").first();
    await row.getByRole("button", { name: new RegExp(initialEvent.titulo) }).click();
    await expect(page.getByRole("dialog", { name: initialEvent.titulo, exact: true })).toBeVisible();
    await expect(page.getByText("Importado do Google", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    const confirm = row.getByRole("button", { name: "Confirmar", exact: true });
    await confirm.click();
    const dialog = page.getByRole("dialog", { name: "Confirmar evento", exact: true });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: /^Confirmar/ }).click();
    await expect(page.getByText("Nenhum evento aguardando confirmação.", { exact: true })).toBeVisible();
    expect(fixture.writes).toEqual([{ path: `/events/${initialEvent.id}/confirm`, body: null }]);
    await page.screenshot({ path: testInfo.outputPath(`agenda-${width}.png`), fullPage: true });
    expectCleanBrowser(safety);
  });

  test(`relatórios anunciam período e mostram pendência sem números inventados em ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);
    const fixture = await fixtures(page);
    await page.goto("/#relatorios");
    await page.locator(".reports-pending").getByRole("button", { name: /^Ver relatório/ }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Relatório ainda não enviado.", { exact: true })).toBeVisible();
    await expect(dialog.getByText("Presentes", { exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Histórico", exact: true }).click();
    await expect(page.getByRole("button", { name: "Histórico", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("Histórico das reuniões da semana anterior. Datas no horário de São Paulo.", { exact: true })).toBeVisible();
    await expect.poll(() => fixture.reportQueries.some((query) => /semana=\d{4}-W\d{2}/.test(query))).toBeTruthy();
    expectCleanBrowser(safety);
  });
}

for (const width of [768, 1024, 1440]) test(`agenda mensal mantém leitura, seleção do dia e detalhe por teclado em ${width}px`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 1000 });
  const safety = await armBrowserSafety(page);
  await loginThroughUi(page);
  const fixture = await fixtures(page);
  await page.goto("/#calendario");
  await page.getByRole("tab", { name: "Mês", exact: true }).click();
  const compact = width < 1440;
  await expect(page.locator(compact ? ".cal" : ".cal-m")).toBeHidden();
  await expect(page.locator(compact ? ".cal-m" : ".cal")).toBeVisible();
  if (compact) {
    const emptyDay = page.locator(".cal-m-cell:not(.off)").filter({ hasNot: page.locator(".cal-m-count") }).first();
    await emptyDay.click();
    await expect(emptyDay).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("Nenhum evento neste dia.", { exact: true })).toBeVisible();
    const day = page.locator(".cal-m-cell").filter({ has: page.locator(".cal-m-count") });
    await expect(day).toBeVisible();
    await day.focus();
    await page.keyboard.press("Enter");
    await expect(day).toHaveAttribute("aria-pressed", "true");
    const dayBounds = await day.boundingBox();
    expect(dayBounds!.width).toBeGreaterThanOrEqual(44);
    expect(dayBounds!.height).toBeGreaterThanOrEqual(44);
  }
  const event = page.locator(compact ? ".cal-m-event" : ".cal .cal-ev").filter({ hasText: initialEvent.titulo });
  await expect(event).toBeVisible();
  const bounds = await event.boundingBox();
  expect(bounds!.width).toBeGreaterThanOrEqual(44);
  expect(bounds!.height).toBeGreaterThanOrEqual(44);
  const title = event.locator(compact ? ".nm" : ".cal-ev-title");
  expect(await title.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(14);
  await expect(event.locator(compact ? ".sub" : ".cal-ev-time")).toHaveText(initialEvent.hora!);
  await expect(title).toHaveText(initialEvent.titulo);
  await page.evaluate(() => document.fonts.ready);
  const words = await title.evaluate((el) => {
    const text = el.firstChild;
    if (!(text instanceof Text)) throw new Error("Título do evento sem texto visível.");
    const bounds = el.getBoundingClientRect();
    return [...(text.textContent ?? "").matchAll(/\S+/g)].map((word) => {
      const range = document.createRange();
      range.setStart(text, word.index!);
      range.setEnd(text, word.index! + word[0].length);
      const lines = [...range.getClientRects()];
      return { text: word[0], lines: lines.length, contained: lines.every((line) => line.left >= bounds.left - 1 && line.right <= bounds.right + 1) };
    });
  });
  for (const word of words) {
    expect(word.lines, `palavra inteira no título: ${word.text}`).toBe(1);
    expect(word.contained, `palavra dentro do evento: ${word.text}`).toBe(true);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
  await event.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: initialEvent.titulo, exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(event).toBeFocused();
  expect(fixture.writes).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath(`agenda-mes-${width}.png`), fullPage: true });
  expectCleanBrowser(safety);
});

test("Central identifica a célula alvo e Enviar conserva panorama somente leitura", async ({ page }) => {
  const safety = await armBrowserSafety(page);
  await loginThroughUi(page);
  const fixture = await fixtures(page);
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/#central-celula");
    await page.getByRole("tab", { name: "Gerenciar células", exact: true }).click();
    await page.getByRole("searchbox", { name: "Buscar célula", exact: true }).fill("nome longo");
    await page.locator(".cc-cell-row").filter({ hasText: cell.nome }).click();
    await expect(page.getByText(`Célula selecionada: ${cell.nome}. As ações abaixo se aplicam a ela.`, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Editar célula", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Editar célula", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.goto("/#enviar");
    await expect(page.getByText("Nova célula de exemplo", { exact: true })).toBeVisible();
    await expect(page.getByText("Aguardando", { exact: true })).toBeVisible();
    await expect(page.getByText("Nenhuma multiplicação registrada ainda.", { exact: true })).toBeVisible();
  }
  expect(fixture.writes).toEqual([]);
  expectCleanBrowser(safety);
});

test("falha de leitura não vira conclusão de ausência de relatório ou multiplicação", async ({ page }) => {
  const safety = await armBrowserSafety(page);
  await loginThroughUi(page);
  const fixture = await fixtures(page);
  fixture.controls.failReports = true;
  fixture.controls.failEnviar = true;
  await page.goto("/#relatorios");
  await expect(page.locator(".ops-v2 [role='alert']")).toContainText("Não foi possível carregar os relatórios");
  await expect(page.getByText("Nenhuma reunião de célula nesta semana.", { exact: true })).toHaveCount(0);
  fixture.controls.failReports = false;
  await page.getByRole("button", { name: "Tentar novamente", exact: true }).click();
  await expect(page.locator(".reports-pending")).toBeVisible();
  await page.goto("/#enviar");
  await expect(page.locator(".ops-v2 [role='alert']")).toContainText("Falha fictícia ao carregar multiplicações");
  await expect(page.getByText("Nenhuma multiplicação aguardando decisão.", { exact: true })).toHaveCount(0);
  fixture.controls.failEnviar = false;
  await page.getByRole("button", { name: "Tentar novamente", exact: true }).click();
  await expect(page.getByText("Nova célula de exemplo", { exact: true })).toBeVisible();
  expect(safety.externalRequests).toEqual([]);
  expect(safety.pageErrors).toEqual([]);
  expect(safety.consoleErrors.filter((message) => !/^Failed to load resource: the server responded with a status of 500/.test(message))).toEqual([]);
});

test("Enviar (contrato futuro 200) consulta aptos, pendências e histórico sem efetuar decisões", async ({ page }) => {
  const safety = await armBrowserSafety(page);
  await showHiddenFeatures(page);
  await loginThroughUi(page);
  const fixture = await fixtures(page);
  const queries: string[] = [];
  await page.route(`${API_URL}/enviar/**`, async route => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': APP_URL, 'Access-Control-Allow-Headers': 'Authorization, Content-Type' } }); return; }
    if (url.pathname.endsWith("/pedidos-lideranca/capacidade")) {
      await route.fulfill({ status: 200, headers: { "Access-Control-Allow-Origin": APP_URL }, json: { solicitar: true, aprovar: true } });
      return;
    }
    if (url.pathname.endsWith("/pedidos-lideranca/meus")) {
      await route.fulfill({ status: 200, headers: { "Access-Control-Allow-Origin": APP_URL }, json: pageOf([]) });
      return;
    }
    queries.push(url.search);
    const history = url.pathname.endsWith('/historico');
    const items = history ? [{ id: 'hist-synthetic', tipo: 'nomear_lider', status: 'aprovada', criada_em: '2026-10-18T12:00:00Z', decidido_em: null, celula_id: cell.id }] : url.searchParams.get('grupo') === 'aptos' ? [] : [{ id: 'person-synthetic', nome: 'Pessoa em formação', situacao: 'pendente', origem: 'legado', apto_lider: false, ultima_avaliacao: null, pendencias: [{ criterio: 'uv', estado: 'indisponivel_nesta_base', descricao: 'UV: indisponível nesta base' }] }];
    await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': APP_URL }, body: JSON.stringify({ items, total: items.length, page: 1, page_size: 25 }) });
  });
  await page.goto('/#enviar');
  const panorama = page.getByRole('region', { name: 'Pessoas e histórico de Enviar' });
  await expect(panorama.getByText('Pessoa em formação', { exact: true })).toBeVisible();
  await expect(panorama.getByText('origem legada, comprovação pendente', { exact: true })).toBeVisible();
  await panorama.getByRole('searchbox', { name: 'Buscar pessoa', exact: true }).fill('Pessoa');
  await panorama.getByRole('button', { name: 'Buscar', exact: true }).click();
  await expect.poll(() => queries.some(q => q.includes('q=Pessoa'))).toBe(true);
  await panorama.getByRole('button', { name: 'Aptos', exact: true }).click();
  await expect(panorama.getByText('Nenhuma pessoa neste filtro.', { exact: true })).toBeVisible();
  await panorama.getByRole('button', { name: 'Histórico', exact: true }).click();
  await expect(panorama.getByText('Nomeação', { exact: true })).toBeVisible();
  await expect(panorama.getByRole('link', { name: 'Decidir na Central de Célula', exact: true })).toHaveAttribute('href', '#central-celula');
  await panorama.getByRole('link', { name: 'Iniciar nomeação ou abertura', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Nomeações', exact: true })).toBeFocused();
  expect(page.url()).toContain('#enviar');
  expect(fixture.writes).toEqual([]);
  expectCleanBrowser(safety);
});

test("líder de célula mantém atalhos sem consultar o panorama restrito à Central", async ({ page }) => {
  const safety = await armBrowserSafety(page);
  await showHiddenFeatures(page);
  await loginThroughUi(page);
  const fixture = await fixtures(page);
  fixture.controls.leader = true;
  const panoramaReads: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() === "GET" && ["/enviar/pessoas", "/enviar/historico"].includes(pathname)) {
      panoramaReads.push(pathname);
    }
  });

  await page.reload();
  await page.goto("/#enviar");
  await expect(page.getByRole("heading", { name: "Enviar", exact: true, level: 1 })).toBeVisible();
  const actions = page.getByRole("navigation", { name: "Ações de Enviar", exact: true });
  await expect(actions.getByRole("link", { name: "Solicitar multiplicação em Minha Célula", exact: true })).toBeVisible();
  await expect(actions.getByRole("link", { name: "Decidir na Central de Célula", exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Nomeações", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Pessoas e histórico de Enviar", exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Avaliar aptidão", exact: true })).toHaveCount(0);
  expect(panoramaReads).toEqual([]);
  expect(fixture.writes).toEqual([]);
  expectCleanBrowser(safety);
});

test("Central permite entrar no conteúdo das abas por Tab com foco visível", async ({ page }) => {
  const safety = await armBrowserSafety(page);
  await loginThroughUi(page);
  const fixture = await fixtures(page);
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/#central-celula");
    const today = page.getByRole("tab", { name: "Hoje", exact: true });
    await today.focus();
    await page.keyboard.press("End");
    const materials = page.getByRole("tab", { name: "Materiais", exact: true });
    await expect(materials).toBeFocused();
    await expect(materials).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Tab");
    const panel = page.getByRole("tabpanel", { name: "Materiais", exact: true });
    await expect(panel).toBeFocused();
    const focus = await panel.evaluate((element) => {
      const style = getComputedStyle(element);
      return { visible: element.matches(":focus-visible"), width: style.outlineWidth, style: style.outlineStyle };
    });
    expect(focus).toEqual({ visible: true, width: "2px", style: "solid" });
    await page.keyboard.press("Shift+Tab");
    await expect(materials).toBeFocused();
    await page.keyboard.press("Home");
    await expect(today).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("tabpanel", { name: "Hoje", exact: true })).toBeFocused();
  }
  expect(fixture.writes).toEqual([]);
  expectCleanBrowser(safety);
});

test("Hoje na Central mostra uma pendência para a única linha da fila", async ({ page }, testInfo) => {
  await loginThroughUi(page);
  await fixtures(page);
  await page.goto("/#central-celula");
  const today = page.getByRole("region", { name: "Hoje na Central" });
  await expect(today.getByText("1 pendência pede atenção.")).toBeVisible();
  await expect(today.locator("li")).toHaveCount(1);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 1000 });
    await today.screenshot({ path: testInfo.outputPath(`central-${width}.png`) });
  }
});

test("Pastor que também lidera célula identifica a origem dos pedidos", async ({ page }, testInfo) => {
  await loginThroughUi(page);
  const fixture = await fixtures(page);
  fixture.controls.leader = true;
  fixture.controls.pastorLeader = true;
  await page.route(/\/cell-requests(?:\?|$)/, (route) => route.request().method() === "OPTIONS" ? route.fallback() : route.fulfill({
    headers: { "Access-Control-Allow-Origin": APP_URL },
    json: pageOf([
      { id: "req-one", tipo: "alterar_dia", status: "aguardando", celula_id: cell.id,
        celula_nome: cell.nome, solicitante_id: "req-author-one", solicitante_nome: "Raquel Laboratório" },
      { id: "req-two", tipo: "alterar_horario", status: "aguardando", celula_id: otherCell.id,
        celula_nome: otherCell.nome, solicitante_id: "req-author-two", solicitante_nome: "Daniel Laboratório" },
    ]),
  }));
  await page.goto("/#minha-celula");
  await page.reload();
  await page.getByRole("tab", { name: "Solicitações", exact: true }).click();
  const requests = page.getByRole("region", { name: "Minhas solicitações" });
  await expect(requests.getByText(`${otherCell.nome} · Pedido por Daniel Laboratório`)).toBeVisible();
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 1000 });
    await requests.screenshot({ path: testInfo.outputPath(`solicitacoes-${width}.png`) });
  }
});

test("Líder pode informar os dados da próxima célula em uma solicitação", async ({ page }, testInfo) => {
  await loginThroughUi(page);
  const fixture = await fixtures(page);
  fixture.controls.leader = true;
  await page.goto("/#minha-celula");
  await page.reload();
  await page.getByRole("tab", { name: "Dados da célula" }).click();
  await page.getByRole("button", { name: "Solicitar multiplicação" }).click();
  const dialog = page.getByRole("dialog", { name: "Solicitar multiplicação" });
  for (const label of ["Dia da reunião", "Horário", "Endereço", "Anfitrião", "Auxiliar", "Data prevista"])
    await expect(dialog.getByLabel(label, { exact: false })).toBeVisible();
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 1000 });
    await dialog.screenshot({ path: testInfo.outputPath(`multiplicacao-${width}.png`) });
  }
  // Sem o nome, o aviso sai junto do botão, no fim da janela, e nada é enviado.
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await dialog.getByRole("button", { name: "Enviar solicitação" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Informe o nome da nova célula.");
    await expectInSight(dialog.getByRole("alert"));
    await expectInSight(dialog.getByRole("button", { name: "Enviar solicitação" }));
    await page.screenshot({ path: testInfo.outputPath(`multiplicacao-erro-${width}.png`) });
  }
  // Hora pela metade não é enviada como se fosse vazia.
  const time = dialog.getByLabel("Horário", { exact: false });
  await dialog.getByLabel("Nome da nova célula").fill("Célula Exemplo Filha");
  await time.focus();
  await page.keyboard.type("19");
  expect(await time.evaluate((input: HTMLInputElement) => [input.value, input.validity.badInput])).toEqual(["", true]);
  await dialog.getByRole("button", { name: "Enviar solicitação" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Informe o nome da nova célula.");
  expect(fixture.writes).toEqual([]);
});

test("Multiplicação devolvida abre pela observação da Central", async ({ page }, testInfo) => {
  await loginThroughUi(page);
  const fixture = await fixtures(page);
  fixture.controls.leader = true;
  await page.route(`${API_URL}/cell-requests**`, (route) => route.request().method() === "GET"
    ? route.fulfill({ headers: { "Access-Control-Allow-Origin": APP_URL }, json: pageOf([{
      id: "devolvida", tipo: "multiplicacao", status: "ajuste_solicitado", celula_id: cell.id, nomes_citados: {},
      payload_proposto: { nome_nova_celula: "Célula Exemplo Filha", membros_transferidos_ids: [] },
      observacao_central: "Confirme com a casa nova antes de marcar o dia da primeira reunião. ".repeat(12).trim(),
    }]) })
    : route.fallback());
  await page.goto("/#minha-celula");
  await page.reload();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("tab", { name: "Solicitações" }).click();
  await page.getByRole("button", { name: "Reenviar" }).click();
  const dialog = page.getByRole("dialog", { name: "Ajustar multiplicação" });
  await expect(dialog.getByRole("button", { name: "Fechar" })).toBeFocused();
  await expectInSight(dialog.getByRole("heading", { name: "Ajustar multiplicação" }));
  await expectInSight(dialog.getByText("Observação da Central:"));
  await expect(dialog.getByLabel("Nome da nova célula")).toHaveValue("Célula Exemplo Filha");
  await page.screenshot({ path: testInfo.outputPath("devolvida-390.png") });
});

test("Decidir abre o pedido exato entre 51 solicitações aguardando", async ({ page }, testInfo) => {
  await loginThroughUi(page);
  await fixtures(page);
  const requests = Array.from({ length: 51 }, (_, index) => ({
    id: `request-example-${index}`,
    tipo: "alterar_dia",
    status: "aguardando",
    celula_nome: `Célula Exemplo ${index + 1}`,
    created_at: new Date(Date.UTC(2026, 8, index + 1)).toISOString(),
    payload_proposto: { dia_reuniao: "Sábado" },
  }));
  const oldest = requests[0]!;
  const newest = requests[50]!;
  const readIds: string[] = [];
  let stale = false;
  await page.route(`${API_URL}/cell-requests**`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const url = new URL(route.request().url());
    if (url.pathname !== "/cell-requests") {
      const request = requests.find((item) => url.pathname === `/cell-requests/${item.id}`);
      if (!request) return route.fallback();
      readIds.push(request.id);
      await route.fulfill({ headers: { "Access-Control-Allow-Origin": APP_URL }, json: {
        ...request, status: stale && request === oldest ? "aprovada" : request.status, eventos: [],
      } });
      return;
    }
    const pageSize = Number(url.searchParams.get("pageSize") ?? 50);
    const pageNumber = Number(url.searchParams.get("page") ?? 1);
    const visible = url.searchParams.get("status") === "aguardando"
      ? requests.filter((item) => !stale || item !== oldest).reverse()
      : [];
    const start = (pageNumber - 1) * pageSize;
    await route.fulfill({ headers: { "Access-Control-Allow-Origin": APP_URL }, json: {
      items: visible.slice(start, start + pageSize), total: visible.length, page: pageNumber, pageSize,
    } });
  });
  await page.goto("/#central-celula");
  const today = page.getByRole("region", { name: "Hoje na Central" });
  const decide = (name: string) => today.getByRole("button", { name: new RegExp(`${name} .*Decidir`) });
  const detail = page.getByRole("region", { name: "Decisão da solicitação" });
  await decide(oldest.celula_nome).click();
  await expect(detail.getByText(oldest.celula_nome, { exact: true })).toBeVisible();
  await expect(detail).toBeFocused();
  expect(new Set(readIds)).toEqual(new Set([oldest.id]));
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await page.getByRole("tab", { name: "Hoje", exact: true }).click();
    await decide(oldest.celula_nome).click();
    await expect(detail).toBeFocused();
    await expectInSight(detail.locator(".panel-title"));
    await expectInSight(detail.getByRole("button", { name: "Fechar detalhe" }));
    await page.screenshot({ path: testInfo.outputPath(`decidir-${width}.png`) });
  }
  await page.getByRole("tab", { name: "Hoje", exact: true }).click();
  await decide(newest.celula_nome).click();
  await expect(detail.getByText(newest.celula_nome, { exact: true })).toBeVisible();
  expect(new Set(readIds)).toEqual(new Set([oldest.id, newest.id]));
  await page.getByRole("tab", { name: "Hoje", exact: true }).click();
  await expect(decide(oldest.celula_nome)).toBeVisible();
  stale = true;
  await decide(oldest.celula_nome).click();
  await expect(page.getByText("Esta solicitação não está mais aguardando decisão.")).toBeVisible();
  await expect(detail).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Fila de solicitações" }).getByRole("button", { name: /Célula Exemplo 1\b/ })).toHaveCount(0);
});

for (const titular of [false, true]) {
  test(`Minha Célula usa só a liderança titular: ${titular ? "titular com membresia externa" : "auxiliar sem célula própria"}`, async ({ page }) => {
    await loginThroughUi(page);
    const fixture = await fixtures(page);
    fixture.controls.leader = true;
    const membershipReads: string[] = [];
    await page.route(`${API_URL}/cells/me/leading`, (route) => route.request().method() === "GET"
      ? route.fulfill({ headers: { "Access-Control-Allow-Origin": APP_URL }, json: titular ? [{ id: cell.id, nome: cell.nome }] : [] })
      : route.fallback());
    await page.route(`${API_URL}/cells/me/next-meeting`, (route) => route.request().method() === "GET"
      ? route.fulfill({ headers: { "Access-Control-Allow-Origin": APP_URL }, json: {
        meeting: { ...meeting, celula_id: otherCell.id },
      } })
      : route.fallback());
    await page.route(`${API_URL}/cells/*/members`, (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const path = new URL(route.request().url()).pathname;
      membershipReads.push(path);
      return path === `/cells/${otherCell.id}/members`
        ? route.fulfill({ status: 404, headers: { "Access-Control-Allow-Origin": APP_URL }, json: { detail: "Célula não encontrada" } })
        : route.fallback();
    });
    await page.route(`${API_URL}/cell-requests`, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const body = route.request().postDataJSON();
      fixture.writes.push({ path: "/cell-requests", body });
      await route.fulfill({ status: body.celula_id === cell.id ? 201 : 404, headers: {
        "Access-Control-Allow-Origin": APP_URL,
      }, json: { id: "pedido-sintetico", ...body, status: "aguardando" } });
    });
    await page.goto("/#minha-celula");
    await page.reload();
    if (!titular) {
      await expect(page.getByRole("heading", { name: "Nenhuma célula vinculada" })).toBeVisible();
      await expect(page.getByRole("tab", { name: "Dados da célula" })).toHaveCount(0);
      await expect(page.getByText("Célula não encontrada")).toHaveCount(0);
      expect(membershipReads).toEqual([]);
      expect(fixture.writes).toEqual([]);
      return;
    }
    await page.getByRole("tab", { name: "Dados da célula" }).click();
    await page.getByRole("button", { name: "Alterar horário" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Novo horário").fill("20:30");
    await dialog.getByRole("button", { name: "Enviar solicitação" }).click();
    await expect(dialog).toBeHidden();
    expect(fixture.writes).toMatchObject([{ path: "/cell-requests", body: {
      celula_id: cell.id, tipo: "alterar_horario", payload_proposto: { horario: "20:30" },
    } }]);
    expect(new Set(membershipReads)).toEqual(new Set([`/cells/${cell.id}/members`]));
  });
}

for (const scenario of ["publicado", "resposta perdida", "regra de negócio", "regra desconhecida"] as const) {
  test(`Decisão exige nova leitura após conflito ou resposta perdida: ${scenario}`, async ({ page }) => {
    await loginThroughUi(page);
    await fixtures(page);
    const request = {
      id: "pedido-em-revisao", tipo: "alterar_dia", status: "aguardando",
      celula_nome: "Célula Exemplo", payload_proposto: { dia_reuniao: "Terça-feira" },
      updated_at: "2026-10-10T12:00:00Z",
    };
    const other = { ...request, id: "outro-pedido-sintetico", celula_nome: "Outra célula" };
    const firstAttempt = { idempotency_key: null, expected_updated_at: request.updated_at };
    const headers = { "Access-Control-Allow-Origin": APP_URL };
    const attempts: unknown[] = [];
    const reads: string[] = [];
    await page.route(`${API_URL}/cell-requests**`, async (route) => {
      const call = route.request();
      const url = new URL(call.url());
      if (call.method() === "GET" && url.pathname === "/cell-requests") {
        const items = request.status === url.searchParams.get("status") ? [request, ...(scenario === "regra de negócio" ? [other] : [])] : [];
        return route.fulfill({ headers, json: pageOf(items) });
      }
      if (call.method() === "GET" && url.pathname === `/cell-requests/${request.id}`) {
        reads.push(request.updated_at);
        return route.fulfill({ headers, json: { ...request, eventos: [] } });
      }
      if (call.method() !== "POST" || url.pathname !== `/cell-requests/${request.id}/approve`) return route.fallback();
      attempts.push(call.postDataJSON());
      if (attempts.length === 1) {
        if (scenario === "publicado" || scenario === "resposta perdida") {
          request.status = "aprovada";
        }
        if (scenario === "resposta perdida") return route.abort();
        return route.fulfill({ status: 409, headers, json: {
          detail: scenario === "regra de negócio" ? "A liderança exige exatamente um acesso ativo da pessoa nesta igreja"
            : scenario === "regra desconhecida" ? "<b>Detalhe interno simulado</b>"
            : "A solicitação já foi decidida.",
        } });
      }
      request.status = "aprovada";
      return route.fulfill({ headers, json: request });
    });
    await page.goto("/#central-celula");
    await page.getByRole("tab", { name: /Solicitações/ }).click();
    const row = page.getByRole("button", { name: /Alterar dia · Célula Exemplo/ });
    const detail = page.getByRole("region", { name: "Decisão da solicitação" });
    await row.click();
    await expect(detail.getByText("Terça-feira", { exact: true })).toBeVisible();
    const approve = detail.getByRole("button", { name: "Aprovar", exact: true });
    await approve.evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    if (scenario === "regra de negócio" || scenario === "regra desconhecida") {
      await expect(detail.getByText(scenario === "regra de negócio"
        ? "Quem vai liderar precisa ter um acesso ativo ao painel, e só um. O administrador confere em Membros da Igreja. Depois, aprove de novo."
        : "A decisão não foi aceita, e nada mudou. Se acontecer de novo, fale com o suporte.", { exact: true })).toBeVisible();
      await expect(detail.getByText("Detalhe interno simulado", { exact: false })).toHaveCount(0);
      expect(attempts).toEqual([firstAttempt]);
      expect(reads).toHaveLength(1);
      if (scenario === "regra de negócio") {
        await page.getByRole("button", { name: /Alterar dia · Outra célula/ }).click();
        await expect(detail.getByText("Quem vai liderar precisa ter um acesso ativo ao painel", { exact: false })).toHaveCount(0);
      }
    } else {
      await expect(detail.getByText("Aprovada", { exact: true })).toBeVisible();
      await expect(approve).toHaveCount(0);
      await expect(page.getByText("Solicitação aprovada.", { exact: true })).toHaveCount(0);
      expect(reads).toHaveLength(1);
      expect(attempts).toEqual([firstAttempt]);
    }
  });
}

for (const decision of [
  { path: "approve", open: null, send: "Aprovar", done: "Solicitação aprovada.", status: "aprovada" },
  { path: "reject", open: "Rejeitar", send: "Confirmar rejeição", done: "Solicitação rejeitada.", status: "rejeitada" },
  { path: "request-adjustment", open: "Pedir ajuste", send: "Enviar ajuste", done: "Ajuste solicitado ao líder.", status: "ajuste_solicitado" },
]) {
  test(`Pedido devolvido e reenviado com a tela aberta não é decidido pela versão antiga: ${decision.path}`, async ({ page }) => {
    await loginThroughUi(page);
    await fixtures(page);
    // Como o servidor escreve: com microssegundos, que uma data do navegador perderia.
    const read = "2026-10-10T12:00:00.123456Z";
    const resubmitted = "2026-10-10T12:07:00.654321Z";
    const request = {
      id: "pedido-reenviado", tipo: "alterar_dia", status: "aguardando",
      celula_nome: "Célula Exemplo", payload_proposto: { dia_reuniao: "Terça-feira" }, updated_at: read,
    };
    const headers = { "Access-Control-Allow-Origin": APP_URL };
    const versions: unknown[] = [];
    await page.route(`${API_URL}/cell-requests**`, async (route) => {
      const call = route.request();
      const url = new URL(call.url());
      if (call.method() === "GET" && url.pathname === "/cell-requests") {
        return route.fulfill({ headers, json: pageOf(request.status === url.searchParams.get("status") ? [request] : []) });
      }
      if (call.method() === "GET" && url.pathname === `/cell-requests/${request.id}`) {
        return route.fulfill({ headers, json: { ...request, eventos: [] } });
      }
      if (call.method() !== "POST" || url.pathname !== `/cell-requests/${request.id}/${decision.path}`) return route.fallback();
      const version = call.postDataJSON().expected_updated_at;
      versions.push(version);
      if (version !== request.updated_at) {
        return route.fulfill({ status: 409, headers, json: { detail: "A solicitação mudou. Recarregue os dados antes de decidir." } });
      }
      request.status = decision.status;
      return route.fulfill({ headers, json: request });
    });
    await page.goto("/#central-celula");
    await page.getByRole("tab", { name: /Solicitações/ }).click();
    await page.getByRole("button", { name: /Alterar dia · Célula Exemplo/ }).click();
    const detail = page.getByRole("region", { name: "Decisão da solicitação" });
    await expect(detail.getByText("Terça-feira", { exact: true })).toBeVisible();

    // Outra pessoa da Central devolveu, e o líder reenviou o mesmo pedido com outros dados.
    request.payload_proposto.dia_reuniao = "Quarta-feira";
    request.updated_at = resubmitted;

    if (decision.open) {
      await detail.getByRole("button", { name: decision.open, exact: true }).click();
      await detail.getByRole("textbox").fill("Observação de teste.");
    }
    const send = detail.getByRole("button", { name: decision.send, exact: true });
    await send.click();
    await expect(detail.getByText("Situação atualizada. Revise a solicitação antes de decidir novamente.", { exact: true })).toBeVisible();
    await expect(detail.getByText("Quarta-feira", { exact: true })).toBeVisible();
    await expect(detail.getByText("Terça-feira", { exact: true })).toHaveCount(0);
    expect(versions).toEqual([read]);
    expect(request.status).toBe("aguardando");

    await send.click();
    await expect(page.getByText(decision.done, { exact: true })).toBeVisible();
    expect(versions).toEqual([read, resubmitted]);
  });
}

for (const width of [390, 1280]) {
  test(`Recusa e botões da Central ficam à vista depois do toque em ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await loginThroughUi(page);
    await fixtures(page);
    const headers = { "Access-Control-Allow-Origin": APP_URL };
    const request = {
      id: "pedido-comprido", tipo: "multiplicacao", status: "aguardando", celula_nome: "Célula Exemplo",
      solicitante_nome: "Pessoa Exemplo", created_at: "2026-10-10T12:00:00Z", updated_at: "2026-10-10T12:00:00.123456Z",
      nomes_citados: { a: "Pessoa Exemplo A", b: "Pessoa Exemplo B", c: "Pessoa Exemplo C" },
      payload_proposto: {
        nome_nova_celula: "Célula Exemplo Filha", novo_lider_id: "a", membros_transferidos_ids: ["a", "b", "c"],
        dia_reuniao: "Quinta-feira", horario: "19:30", endereco: "Rua Exemplo, 120, Bairro Exemplo",
        anfitriao_id: "b", auxiliar_id: "c", data_prevista: "2026-11-10", descendencia: "Exemplo",
      },
    };
    let unreachable = false;
    await page.route(`${API_URL}/cell-requests**`, (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/cell-requests") {
        return route.fulfill({ headers, json: pageOf(url.searchParams.get("status") === "aguardando" ? [request] : []) });
      }
      if (route.request().method() === "POST") {
        return route.fulfill({ status: 409, headers, json: { detail: "liderId: pessoa já lidera uma célula ativa" } });
      }
      return unreachable ? route.abort() : route.fulfill({ headers, json: { ...request, eventos: [] } });
    });
    await page.goto("/#central-celula");
    await page.getByRole("tab", { name: /Solicitações/ }).click();
    await page.getByRole("button", { name: /Multiplicação · Célula Exemplo/ }).click();
    const detail = page.getByRole("region", { name: "Decisão da solicitação" });
    const approve = detail.getByRole("button", { name: "Aprovar", exact: true });
    const notice = detail.getByRole("status");

    await approve.click();
    await expect(notice).toHaveText("Quem vai liderar a célula nova já lidera outra. Toque em Pedir ajuste para o líder escolher outra pessoa.");
    await expectInSight(notice);
    for (const name of ["Aprovar", "Pedir ajuste", "Rejeitar"]) await expectInSight(detail.getByRole("button", { name, exact: true }));
    await page.screenshot({ path: testInfo.outputPath(`recusa-${width}.png`) });

    unreachable = true;
    await approve.click();
    await expect(notice).toHaveText("Não foi possível confirmar a situação. Confira novamente antes de decidir.");
    await expectInSight(notice);
    await expectInSight(detail.getByRole("button", { name: "Conferir situação" }));
    await expect(approve).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`sem-conferir-${width}.png`) });
  });
}

test("Enviar e Central mostram bairro e recusa de Reencontro", async ({ page }, testInfo) => {
  const safety = await armBrowserSafety(page);
  await showHiddenFeatures(page);
  await loginThroughUi(page);
  const fixture = await fixtures(page);
  const recusas: string[] = [];
  const id = "pedido-ficticio";
  await page.route(`${API_URL}/enviar/pedidos-lideranca**`, async route => {
    const path = new URL(route.request().url()).pathname;
    const cors = {
      "Access-Control-Allow-Origin": APP_URL,
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    };
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: cors });
    } else if (path.endsWith("/capacidade")) {
      await route.fulfill({ headers: cors, json: { solicitar: true, aprovar: true } });
    } else if (path.endsWith("/meus")) {
      await route.fulfill({ headers: cors, json: pageOf([]) });
    } else if (path.endsWith(`/${id}/aprovar`) && route.request().method() === "POST") {
      recusas.push(id);
      await route.fulfill({ status: 422, headers: cors, json: { detail: "A pessoa ainda não fez o Reencontro." } });
    } else if (route.request().method() === "GET") {
      await route.fulfill({ headers: cors, json: [{
        id, candidato: "Pessoa fictícia", celula_id: null, celula_nome: null,
        nome: "Célula fictícia", bairro: "Bairro fictício", cobertura: "Equipe fictícia",
      }] });
    } else {
      await route.fallback();
    }
  });
  for (const largura of [390, 1280]) {
    await page.setViewportSize({ width: largura, height: 900 });
    await page.goto("/#enviar");
    const formulario = page.getByRole("form", { name: "Solicitar liderança de célula" });
    await expect(formulario.getByLabel("Bairro")).toBeVisible();
    await formulario.screenshot({ path: testInfo.outputPath(`enviar-${largura}.png`) });
    await page.goto("/#central-celula");
    await page.getByRole("tab", { name: "Solicitações" }).click();
    const fila = page.getByRole("region", { name: "Pedidos de liderança" });
    await expect(fila.getByText("Bairro: Bairro fictício")).toBeVisible();
    await fila.getByRole("button", { name: "Aprovar abertura" }).click();
    await fila.getByRole("button", { name: "Confirmar aprovação" }).click();
    await expect(fila.getByRole("alert")).toHaveText("A pessoa ainda não fez o Reencontro.");
    await expect(fila.getByRole("button", { name: "Confirmar aprovação" })).toBeVisible();
    await fila.screenshot({ path: testInfo.outputPath(`central-${largura}.png`) });
  }
  expect(recusas).toEqual([id, id]);
  expect(fixture.writes).toEqual([]);
  expectCleanBrowser({
    ...safety,
    consoleErrors: safety.consoleErrors.filter(message => !/^Failed to load resource: the server responded with a status of 422/.test(message)),
  });
});

for (const width of [390, 1280]) {
  test(`CAP34 recusa de origem, ficha ausente e rejeição em ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await loginThroughUi(page);
    await fixtures(page);
    const headers = { "Access-Control-Allow-Origin": APP_URL };
    const originalVersion = "2026-10-10T12:00:00.123456Z";
    const newVersion = "2026-10-10T12:00:00.123457Z";
    const request = {
      id: "pedido-origem", tipo: "multiplicacao", status: "aguardando",
      celula_nome: "Célula Origem Sintética", updated_at: originalVersion,
      payload_proposto: { nome_nova_celula: "Célula Filha Sintética" },
    };
    const other = { ...request, id: "pedido-vizinho", celula_nome: "Célula Vizinha Sintética" };
    const destination = {
      ...request, id: "pedido-destino", tipo: "transferir_membro", celula_nome: "Célula Transferência Sintética",
      payload_proposto: { celula_destino_id: "ops-cell-B" },
    };
    const attempts: { action: string; version: string }[] = [];
    let refusal: { status: number; detail: string } = {
      status: 409, detail: "A liderança ou a célula de origem mudou desde a solicitação",
    };

    await page.route(`${API_URL}/cell-requests**`, (route) => {
      const call = route.request();
      const url = new URL(call.url());
      const [, , id, action] = url.pathname.split("/");
      if (call.method() === "GET" && !id) {
        return route.fulfill({ headers, json: pageOf([request, other, destination].filter(
          (item) => item.status === url.searchParams.get("status"),
        )) });
      }
      const item = [request, other, destination].find((candidate) => candidate.id === id);
      if (!item) return route.fallback();
      if (call.method() === "GET") return route.fulfill({ headers, json: { ...item, eventos: [] } });
      if (call.method() !== "POST") return route.fallback();
      attempts.push({ action: action!, version: call.postDataJSON().expected_updated_at });
      if (action === "reject") {
        expect(call.postDataJSON().observacao_central).toBe("Observação fictícia para o líder.");
        item.status = "rejeitada";
        return route.fulfill({ headers, json: item });
      }
      return route.fulfill({ status: refusal.status, headers, json: { detail: refusal.detail } });
    });

    await page.goto("/#central-celula");
    await page.getByRole("tab", { name: /Solicitações/ }).click();
    const open = (name: string) => page.getByRole("button", { name }).click();
    const detail = page.getByRole("region", { name: "Decisão da solicitação" });
    const button = (name: string) => detail.getByRole("button", { name, exact: true });
    const banner = detail.getByRole("status");
    const control = { timeout: 2_000 };
    const missing = "Não foi possível encontrar a ficha de quem vai liderar a nova célula.";
    const origin = "A célula trocou de líder ou foi desativada depois deste pedido. Rejeite este pedido. Um novo pedido exige uma célula ativa e deve ser feito pelo líder atual.";
    await open("Multiplicação · Célula Origem Sintética");
    await button("Aprovar").click();
    await expect.soft(banner).toHaveText(origin, control);
    await expect(button("Pedir ajuste")).toHaveCount(0);

    refusal = { status: 409, detail: "liderId: pessoa já lidera uma célula ativa" };
    await button("Aprovar").click();
    await expect(banner).toContainText("Quem vai liderar a célula nova já lidera outra.");
    await expect.soft(banner).not.toContainText("Toque em Pedir ajuste", control);
    await expect.soft(button("Pedir ajuste")).toHaveCount(0, control);
    await page.screenshot({ path: testInfo.outputPath(`segunda-recusa-${width}.png`) });

    refusal = { status: 422, detail: "liderId: pessoa não encontrada nesta igreja" };
    await button("Aprovar").click();
    await expect.soft(banner).toHaveText(`${missing} Rejeite este pedido.`, control);
    await expect.soft(button("Pedir ajuste")).toHaveCount(0, control);

    request.updated_at = newVersion;
    refusal = { status: 409, detail: "A solicitação mudou. Recarregue os dados antes de decidir." };
    await button("Aprovar").click();
    await expect(banner).toHaveText("Situação atualizada. Revise a solicitação antes de decidir novamente.");
    await expect(button("Pedir ajuste")).toBeVisible();
    refusal = { status: 422, detail: "liderId: pessoa não encontrada nesta igreja" };
    await button("Aprovar").click();
    await expect.soft(banner).toHaveText(`${missing} Toque em Pedir ajuste para o líder escolher outra pessoa.`, control);
    await page.screenshot({ path: testInfo.outputPath(`ficha-ausente-${width}.png`) });

    await button("Rejeitar").click();
    await detail.getByRole("textbox").fill("Observação fictícia para o líder.");
    await button("Confirmar rejeição").click();
    await expect(page.getByText("Solicitação rejeitada.", { exact: true })).toBeVisible();
    expect(attempts).toEqual([
      ...Array.from({ length: 4 }, () => ({ action: "approve", version: originalVersion })),
      { action: "approve", version: newVersion }, { action: "reject", version: newVersion },
    ]);

    await open("Multiplicação · Célula Vizinha Sintética");
    await expect(button("Pedir ajuste")).toBeVisible();
    await expect(banner).toHaveCount(0);
    await open("Transferir membro · Célula Transferência Sintética");
    refusal = { status: 409, detail: "celula_destino_id: a célula de destino está inativa" };
    await button("Aprovar").click();
    await expect(banner).toHaveText("A célula de destino está desativada. Rejeite este pedido. Se a mudança ainda valer, transfira a pessoa em Gerenciar células.");
    await expect(button("Pedir ajuste")).toHaveCount(0);
  });
}

for (const width of [390, 1280]) {
  for (const flow of ["Alterar dia", "Solicitar multiplicação"]) {
    test(`CAP34 criação sem aviso duplicado: ${flow} em ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await loginThroughUi(page);
      const fixture = await fixtures(page);
      fixture.controls.leader = true;
      let active = true;
      const proposal = "Proposta fictícia para rever após a recusa.";
      const conflict = "A célula de origem está inativa";
      const attempts: unknown[] = [];
      const created: unknown[] = [];
      await page.route(`${API_URL}/cell-requests**`, async (route) => {
        const call = route.request();
        const headers = { "Access-Control-Allow-Origin": APP_URL };
        if (call.method() === "GET") return route.fulfill({ headers, json: pageOf(created) });
        if (call.method() !== "POST" || new URL(call.url()).pathname !== "/cell-requests") return route.fallback();
        const body = call.postDataJSON();
        attempts.push(body);
        if (!active) return route.fulfill({ status: 409, headers, json: { detail: conflict } });
        const item = { id: "pedido-origem-reativada", ...body, status: "aguardando" };
        created.push(item);
        return route.fulfill({ status: 201, headers, json: item });
      });

      await page.goto("/#minha-celula");
      await page.reload();
      await page.getByRole("tab", { name: "Dados da célula" }).click();
      await page.getByRole("button", { name: flow, exact: true }).click();
      const dialog = page.getByRole("dialog");
      const send = dialog.getByRole("button", { name: "Enviar solicitação" });
      if (flow === "Alterar dia") {
        await dialog.getByLabel("Novo dia da reunião").selectOption("Terça-feira");
        await dialog.getByLabel("Motivo (opcional)").fill(proposal);
      } else {
        await dialog.getByLabel("Nome da nova célula").fill("Célula Filha Fictícia");
        await dialog.getByLabel("Novo líder", { exact: true }).selectOption(members[0]!.pessoa_id);
      }

      active = false;
      await send.click();
      await expect(dialog.getByRole("alert")).toHaveText(conflict);
      if (flow === "Alterar dia") {
        await expect(dialog.getByLabel("Novo dia da reunião")).toHaveValue("Terça-feira");
        await expect(dialog.getByLabel("Motivo (opcional)")).toHaveValue(proposal);
      } else {
        await expect(dialog.getByLabel("Nome da nova célula")).toHaveValue("Célula Filha Fictícia");
        await expect(dialog.getByLabel("Novo líder", { exact: true })).toHaveValue(members[0]!.pessoa_id);
      }
      await send.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`conflito-${width}.png`) });
      await expect.soft(page.getByRole("region", { name: "Notificações" }).getByText(conflict))
        .toHaveCount(0, { timeout: 1_500 });
      expect(attempts).toHaveLength(1);
      expect(created).toHaveLength(0);

      active = true;
      await send.click({ trial: true, timeout: 2_500 });
      expect(attempts).toHaveLength(1);
      expect(created).toHaveLength(0);
      await send.click({ timeout: 3_000 });
      await expect(dialog).toBeHidden();
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toEqual(attempts[0]);
      expect(created).toHaveLength(1);
      await page.screenshot({ path: testInfo.outputPath(`pedido-enviado-${width}.png`) });
    });
  }
}

test("CAP34 criação sem aviso da sessão anterior", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginThroughUi(page);
  const fixture = await fixtures(page);
  fixture.controls.leader = true;
  const headers = { "Access-Control-Allow-Origin": APP_URL };
  const nextToken = "new-leader-cap34-test";
  let firstAuthorization = "";
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`${API_URL}/cell-requests`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    firstAuthorization = route.request().headers().authorization!;
    await pending;
    await route.fulfill({ status: 201, headers, json: { id: "pedido-da-sessao-anterior", status: "aguardando" } });
  });
  await page.route(`${API_URL}/auth/logout`, (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 204, headers }) : route.fallback());
  const openDay = async () => {
    await page.goto("/#minha-celula");
    await page.getByRole("tab", { name: "Dados da célula" }).click();
    await page.getByRole("button", { name: "Alterar dia" }).click();
  };
  await page.goto("/#minha-celula");
  await page.reload();
  await openDay();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Novo dia da reunião").selectOption("Terça-feira");
  await dialog.getByRole("button", { name: "Enviar solicitação" }).click();
  await expect.poll(() => firstAuthorization !== "").toBe(true);
  await expect(dialog.getByRole("button", { name: "Enviando…" })).toBeDisabled();

  // Sai da área com a escrita em voo e encerra a sessão pela navegação existente.
  await page.goto("/#dashboard");
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Sair", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Entre na sua igreja" })).toBeVisible();
  await page.route(`${API_URL}/**`, (route) => {
    const call = route.request();
    const original = call.headers();
    if (original.authorization !== `Bearer ${nextToken}`) return route.fallback();
    return route.fallback({ headers: { ...original, authorization: firstAuthorization } });
  });
  await page.route(`${API_URL}/auth/login`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const result = await route.fetch();
    await route.fulfill({ response: result, json: {
      ...await result.json(), token: nextToken, nome: "Outra liderança fictícia",
      appUserId: "00000000-0000-4000-8000-000000000017", roles: ["lider_celula"],
    } });
  });
  await page.getByLabel("E-mail").fill(E2E_USER.email);
  await page.getByRole("textbox", { name: "Senha", exact: true }).fill(E2E_USER.password);
  await page.getByRole("button", { name: "Entrar" }).click();
  await expect(page.getByRole("link", { name: /Outra liderança fictícia Meu perfil/ })).toBeVisible();
  await openDay();
  await expect(dialog.getByLabel("Novo dia da reunião")).toHaveValue("");
  await dialog.getByLabel("Novo dia da reunião").selectOption("Quarta-feira");

  const oldResponse = page.waitForResponse((result) => result.url() === `${API_URL}/cell-requests`
    && result.request().method() === "POST" && result.status() === 201);
  release();
  expect(await (await oldResponse).finished()).toBeNull();
  await expect(dialog.getByLabel("Novo dia da reunião")).toHaveValue("Quarta-feira");
  await expect(page.getByText("Solicitação enviada para aprovação.", { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

for (const width of [390, 1280]) {
  test(`CAP35 hora de cada reunião em três superfícies em ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await loginThroughUi(page);
    const fixture = await fixtures(page);
    const headers = { "Access-Control-Allow-Origin": APP_URL, "Cache-Control": "no-store" };
    const date = "2026-12-23";
    const meetingsOnDate = [
      { id: "cap35-reuniao-a", hora: "19:30" },
      { id: "cap35-reuniao-b", hora: "20:30" },
      { id: "cap35-reuniao-meia-noite", hora: "00:00" },
      { id: "cap35-reuniao-api-antiga" },
    ].map((meeting) => ({ ...meeting, celulaId: cell.id, data: date, tema: "Tema fictício", status: "realizada" }));
    const pendingReads: string[] = [];
    const reportReads: string[] = [];
    const writes: string[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith(API_URL) && ["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) {
        writes.push(request.url());
      }
    });
    await page.route(`${API_URL}/cell-central/pending-reports**`, (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      pendingReads.push(new URL(route.request().url()).search);
      return route.fulfill({ headers, json: {
        items: meetingsOnDate.map((item) => ({
          reuniao_id: item.id, celula_id: cell.id, celula_nome: cell.nome, lider_nome: "Liderança fictícia", data: item.data,
          ...("hora" in item ? { hora: item.hora } : {}),
        })),
        page: 1, page_size: 20, total: meetingsOnDate.length,
      } });
    });
    await page.route(`${API_URL}/cells/${cell.id}/reunioes`, (route) =>
      route.request().method() === "GET" ? route.fulfill({ headers, json: meetingsOnDate }) : route.fallback());
    await page.route(`${API_URL}/cell-meetings/cap35-*/**`, (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const [, , id, resource] = new URL(route.request().url()).pathname.split("/");
      const meeting = meetingsOnDate.find((item) => item.id === id);
      if (!meeting) return route.fallback();
      if (resource === "visitor-expectations") return route.fulfill({ headers, json: { expectations: [] } });
      if (resource !== "report") return route.fallback();
      reportReads.push(meeting.id);
      return route.fulfill({ headers, json: {
        meeting_id: meeting.id, celula_id: cell.id, data: date, tema: meeting.tema,
        relatorio_status: "pendente", oferta_valor: null, observacoes: null, presencas: [], visitantes: [], records: [],
      } });
    });

    await page.goto("/#central-celula");
    const card = page.getByRole("button", { name: /Relatório pendente.*Ver relatórios/ });
    const prettyDate = "23 de dezembro de 2026";
    await expect(card).toHaveCount(4);
    for (const hour of ["19:30", "20:30", "00:00"]) await expect.soft(
      page.getByRole("button", { name: new RegExp(`Relatório pendente.*${prettyDate} às ${hour}.*Ver relatórios`) }),
    ).toHaveCount(1, { timeout: 1_500 });
    await expect.soft(card.filter({ has: page.getByText(`Liderança fictícia · reunião em ${prettyDate}`, { exact: true }) })).toHaveCount(1, { timeout: 1_500 });
    await expect(card.getByText("Tema fictício")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("hoje-central.png") });
    await card.nth(1).click();

    const table = page.getByRole("region", { name: "Relatórios pendentes" });
    await expect(table.locator("tbody tr")).toHaveCount(4);
    for (const hour of ["19:30", "20:30", "00:00"]) {
      await expect.soft(table.getByRole("cell", { name: `${prettyDate} às ${hour}`, exact: true }))
        .toHaveCount(1, { timeout: 1_500 });
    }
    await expect.soft(table.getByRole("cell", { name: prettyDate, exact: true })).toHaveCount(1, { timeout: 1_500 });
    await expect(table.getByText("Tema fictício")).toHaveCount(0);
    await table.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("ver-relatorios.png") });
    expect(pendingReads).toHaveLength(2);

    fixture.controls.leader = true;
    await page.goto("/#minha-celula");
    await page.reload();
    const select = page.getByRole("combobox", { name: "Reunião do relatório" });
    await expect(select.getByRole("option")).toHaveCount(4);
    const datedTheme = `quarta-feira, ${prettyDate} — Tema fictício`;
    for (const hour of ["19:30", "20:30", "00:00"]) await expect.soft(
      select.getByRole("option", { name: `${hour} · ${datedTheme}`, exact: true }),
    ).toHaveCount(1, { timeout: 1_500 });
    await expect(select.getByRole("option", { name: datedTheme, exact: true }).last()).toHaveAttribute("value", "cap35-reuniao-api-antiga");
    await select.selectOption("cap35-reuniao-a");
    await expect.poll(() => reportReads.at(-1)).toBe("cap35-reuniao-a");
    await select.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("minha-celula-primeira.png") });
    await select.selectOption("cap35-reuniao-b");
    await expect.poll(() => reportReads.at(-1)).toBe("cap35-reuniao-b");
    await expect(select).toHaveValue("cap35-reuniao-b");
    await select.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("minha-celula.png") });
    expect(writes).toEqual([]);
  });
}

for (const surface of ["minha-celula", "enviar"]) {
  test(`CAP34 histórico não retorna depois de sair e entrar em ${surface}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await loginThroughUi(page);
    const fixture = await fixtures(page);
    fixture.controls.leader = true;
    const headers = { "Access-Control-Allow-Origin": APP_URL };
    const nextToken = "cap34-historico-outra-sessao";
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let oldSeen = 0;
    let currentSeen = 0;
    const writes: string[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith(`${API_URL}/cell-requests`) && ["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) {
        writes.push(request.method());
      }
    });
    const item = (id: string, text: string) => ({
      id, tipo: "alterar_dia", status: "ajuste_solicitado", celula_id: cell.id,
      solicitante_id: "pessoa-exemplo", observacao_central: text, payload_proposto: { dia_reuniao: "Quarta-feira" },
    });

    const open = async () => {
      await page.goto(`/#${surface}`);
      if (surface === "minha-celula") await page.getByRole("tab", { name: "Solicitações", exact: true }).click();
    };
    await page.route(`${API_URL}/**`, (route) => {
      const orig = route.request().headers();
      if (orig.authorization !== `Bearer ${nextToken}`) return route.fallback();
      return route.fallback({ headers: { ...orig, authorization: `Bearer ${LOCAL_TOKEN}` } });
    });
    await page.route(`${API_URL}/cell-requests?**`, async (route) => {
      const request = route.request();
      if (request.method() === "OPTIONS") return route.fallback();
      if (request.method() !== "GET") return route.fallback();
      if (request.headers().authorization === `Bearer ${nextToken}`) {
        currentSeen += 1;
        return route.fulfill({ headers, json: pageOf([item("pedido-b", "Pedido autorizado da conta atual")]) });
      }
      oldSeen += 1;
      await pending;
      const status = surface === "enviar" ? 500 : 200;
      return route.fulfill({ status, headers, json: status === 500
        ? { detail: "Erro tardio da conta anterior" }
        : pageOf([item("pedido-a", "Pedido da conta anterior")]) });
    });
    await page.route(`${API_URL}/auth/logout`, (route) => route.request().method() === "POST"
      ? route.fulfill({ status: 204, headers }) : route.fallback());
    await page.route(`${API_URL}/auth/login`, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const result = await route.fetch();
      return route.fulfill({ response: result, json: {
        ...await result.json(), token: nextToken, nome: "Conta fictícia de teste",
        appUserId: "00000000-0000-4000-8000-000000000019", roles: ["lider_celula"],
      } });
    });

    await page.goto(`/#${surface}`);
    await page.reload();
    await open();
    const history = page.getByRole("region", { name: "Minhas solicitações" });
    await expect(history).toBeVisible();
    await expect.poll(() => oldSeen).toBe(1);
    await page.getByRole("button", { name: "Sair", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Entre na sua igreja" })).toBeVisible();
    await expect(history).toHaveCount(0);
    await page.getByLabel("E-mail").fill(E2E_USER.email);
    await page.getByRole("textbox", { name: "Senha", exact: true }).fill(E2E_USER.password);
    await page.getByRole("button", { name: "Entrar" }).click();
    await expect(page.getByRole("link", { name: /Conta fictícia de teste Meu perfil/ })).toBeVisible();
    await open();

    await expect(history.getByText("Pedido autorizado da conta atual")).toBeVisible();
    const oldResponse = page.waitForResponse((response) => response.url().startsWith(`${API_URL}/cell-requests?`)
      && response.request().headers().authorization === `Bearer ${LOCAL_TOKEN}`);
    release();
    expect(await (await oldResponse).finished()).toBeNull();
    await expect(history.getByText("Pedido autorizado da conta atual")).toBeVisible();
    await expect(history.getByText("Pedido da conta anterior")).toHaveCount(0);
    await expect(history.getByRole("alert")).toHaveCount(0);
    await expect(history.getByRole("button", { name: "Reenviar" })).toHaveCount(1);
    expect(currentSeen).toBe(1);
    expect(writes).toEqual([]);
    await history.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`historico-${surface}.png`) });
  });
}

test("CAP35 sair e voltar desmonta as duas listagens com o GET anterior pendente", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginThroughUi(page);
  const fixture = await fixtures(page);
  const headers = { "Access-Control-Allow-Origin": APP_URL, "Cache-Control": "no-store" };
  let reports = 0;
  let meetingsRead = 0;
  let releaseReports!: () => void;
  let releaseMeetings!: () => void;
  const oldReports = new Promise<void>((resolve) => { releaseReports = resolve; });
  const oldMeetings = new Promise<void>((resolve) => { releaseMeetings = resolve; });
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.url().startsWith(API_URL) && ["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) {
      writes.push(request.method());
    }
  });

  await page.route(`${API_URL}/cell-central/pending-reports**`, async (route) => {
    const request = route.request();
    if (request.method() !== "GET" || new URL(request.url()).searchParams.get("page_size") === "100") {
      return route.fallback();
    }
    const old = ++reports === 1;
    if (old) await oldReports;
    return route.fulfill({ headers, json: { items: [{
      reuniao_id: old ? "relatorio-antigo" : "relatorio-atual", celula_id: cell.id,
      celula_nome: old ? "Célula da listagem antiga" : "Célula da listagem atual",
      lider_nome: "Liderança fictícia", data: "2026-12-23", hora: old ? "19:30" : "00:00",
    }], page: 1, page_size: 20, total: 1 } });
  });
  await page.goto("/#central-celula");
  const manage = page.getByRole("tab", { name: "Gerenciar células" });
  const list = page.getByRole("region", { name: "Relatórios pendentes" });
  await manage.click();
  await expect.poll(() => reports).toBe(1);
  await page.getByRole("tab", { name: "Hoje", exact: true }).click();
  await expect(list).toHaveCount(0);
  await manage.click();
  await expect(list.getByText("Célula da listagem atual")).toBeVisible();
  const oldReportResponse = page.waitForResponse((response) => response.url().includes("/cell-central/pending-reports?")
    && new URL(response.url()).searchParams.get("page_size") !== "100");
  releaseReports();
  expect(await (await oldReportResponse).finished()).toBeNull();
  await expect(list.getByText("Célula da listagem atual")).toBeVisible();
  await expect(list.getByText("Célula da listagem antiga")).toHaveCount(0);

  await page.route(`${API_URL}/cells/${cell.id}/reunioes`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const old = ++meetingsRead === 1;
    if (old) await oldMeetings;
    return route.fulfill({ headers, json: [{
      ...meetings[0], tema: old ? "Tema da listagem antiga" : "Tema da listagem atual", hora: old ? "19:30" : "00:00",
    }] });
  });
  fixture.controls.leader = true;
  await page.goto("/#minha-celula");
  await page.reload();
  await expect.poll(() => meetingsRead).toBe(1);
  await page.goto("/#calendario");
  await expect(page.getByRole("region", { name: "Agenda da igreja" })).toBeVisible();
  await page.goto("/#minha-celula");
  const picker = page.getByRole("combobox", { name: "Reunião do relatório" });
  await expect(picker.getByRole("option", { name: /00:00.*Tema da listagem atual/ })).toHaveCount(1);
  const oldMeetingResponse = page.waitForResponse((response) => response.url() === `${API_URL}/cells/${cell.id}/reunioes`);
  releaseMeetings();
  expect(await (await oldMeetingResponse).finished()).toBeNull();
  await expect(picker.getByRole("option", { name: /00:00.*Tema da listagem atual/ })).toHaveCount(1);
  await expect(picker.getByRole("option", { name: /Tema da listagem antiga/ })).toHaveCount(0);
  expect(writes).toEqual([]);
});
