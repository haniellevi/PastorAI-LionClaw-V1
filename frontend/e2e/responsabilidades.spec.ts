import { expect, test } from '@playwright/test';
import { API_URL, APP_URL, armBrowserSafety, expectCleanBrowser, loginThroughUi, resetHarness } from './support/helpers';

// All identities and records are synthetic. No external providers or database.
for (const width of [390, 1440]) {
  test(`atribui e encerra responsabilidade com histórico em ${width}px`, async ({ page, request }) => {
    await resetHarness(request);
    const safety = await armBrowserSafety(page);
    await page.setViewportSize({ width, height: 900 });
    let rows: Record<string, unknown>[] = [];
    const cors = { 'Access-Control-Allow-Origin': APP_URL, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
    await page.route(url => url.origin === API_URL && url.pathname.startsWith('/responsabilidades'), async route => {
      const req = route.request();
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      if (new URL(req.url()).pathname === '/responsabilidades/capacidades') return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ escrita_habilitada: true, retificacao_disponivel: false }) });
      if (req.method() === 'POST') {
        const input = req.postDataJSON();
        if (new URL(req.url()).pathname.endsWith('/encerrar')) {
          rows = [{ ...rows[0], fim: input.fim, encerrada_em: '2026-10-21T12:00:00Z' }];
        } else rows = [{ id: '00000000-0000-4000-8000-000000000088', ...input, encerrada_em: null }];
      }
      await route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(req.method() === 'GET' ? rows : rows[0]) });
    });
    await page.route(url => url.origin === API_URL && /^\/contacts(?:\/|$)/.test(url.pathname), async route => {
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      const pessoa = { id: '00000000-0000-4000-8000-000000000077', nome: 'Pessoa sintética', arquivada: false };
      await route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(new URL(route.request().url()).pathname.endsWith('/lookup') ? { items: [pessoa], total: 1, page: 1, pageSize: 25 } : pessoa) });
    });
    await loginThroughUi(page);
    await page.goto('/#responsabilidades');
    await expect(page.getByRole('heading', { name: 'Responsabilidades', exact: true })).toBeVisible();
    await expect(page.getByText('Nenhuma responsabilidade encontrada neste filtro.')).toBeVisible();
    await page.getByRole('button', { name: 'Nova atribuição' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Atribuir responsabilidade' })).toBeFocused();
    await page.getByRole('button', { name: 'Pessoa sintética', exact: true }).click();
    await page.getByLabel('Setor', { exact: true }).selectOption('agenda');
    await page.getByLabel('Início', { exact: true }).fill('2026-01-01');
    await page.getByRole('button', { name: 'Atribuir', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Atribuição registrada' })).toBeVisible();
    await expect(page.getByRole('article')).toContainText('Vigente');
    await page.getByRole('button', { name: 'Encerrar', exact: true }).click();
    await page.getByLabel('Fim (confirmar encerramento)').fill('2099-01-01');
    await page.getByRole('button', { name: 'Confirmar encerramento' }).click();
    await expect(page.getByRole('article')).toContainText('Encerramento registrado');
    await expect(page.getByRole('article')).toContainText('Pessoa sintética');
    await expect(page.getByRole('button', { name: 'Encerrar', exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expectCleanBrowser(safety);
  });
}
test('recusa do servidor oculta ações mesmo com papel local autorizado', async ({ page, request }) => {
  await resetHarness(request);
  await armBrowserSafety(page);
  await page.route(`${API_URL}/responsabilidades?**`, route => route.fulfill({ status: 403, headers: { 'Access-Control-Allow-Origin': APP_URL }, contentType: 'application/json', body: '{"detail":"Sem permissão"}' }));
  await loginThroughUi(page);
  await page.goto('/#responsabilidades');
  await expect(page.getByRole('alert').filter({ hasText: 'Acesso restrito' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Nova atribuição' })).toHaveCount(0);
});
test('escrita fechada no servidor mantém histórico e bloqueia ações sem gravar', async ({ page, request }) => {
  await resetHarness(request);
  const safety = await armBrowserSafety(page);
  const cors = { 'Access-Control-Allow-Origin': APP_URL, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
  const posts: string[] = [];
  const row = { id: '00000000-0000-4000-8000-000000000089', pessoa_id: '00000000-0000-4000-8000-000000000077', setor: 'agenda', inicio: '2026-01-01', fim: null, encerrada_em: null };
  await page.route(url => url.origin === API_URL && url.pathname.startsWith('/responsabilidades'), async route => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (req.method() === 'POST') { posts.push(req.url()); return route.fulfill({ status: 503, headers: cors, contentType: 'application/json', body: '{"detail":"O registro de responsabilidades ainda não foi habilitado. A consulta continua disponível."}' }); }
    const body = new URL(req.url()).pathname === '/responsabilidades/capacidades' ? { escrita_habilitada: false, retificacao_disponivel: false } : [row];
    await route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.route(url => url.origin === API_URL && /^\/contacts(?:\/|$)/.test(url.pathname), async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    await route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ id: row.pessoa_id, nome: 'Pessoa sintética', arquivada: false }) });
  });
  await loginThroughUi(page);
  await page.goto('/#responsabilidades');
  await expect(page.getByRole('status').filter({ hasText: 'ainda não foi habilitado' })).toBeVisible();
  await expect(page.getByRole('article')).toContainText('Vigente');
  await expect(page.getByRole('button', { name: 'Nova atribuição' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Encerrar', exact: true })).toBeDisabled();
  await expect(page.getByText('Retificação de lançamento errado ainda não está disponível nesta tela.')).toBeVisible();
  expect(posts).toEqual([]);
  await expectCleanBrowser(safety);
});
// Retificação (R4): contrato futuro simulado; nenhum backend real.
for (const scenario of [
  { nome: 'setor visível mantido', setor: 'agenda', rotulo: 'Agenda', destino: 'agenda' },
  { nome: 'setor oculto mantido', setor: 'universidade_vida', rotulo: 'Setor do registro original', destino: 'universidade_vida' },
  { nome: 'setor oculto trocado', setor: 'universidade_vida', rotulo: 'Setor do registro original', escolhas: ['agenda'], destino: 'agenda' },
  { nome: 'retorno à opção de manter setor oculto', setor: 'universidade_vida', rotulo: 'Setor do registro original', escolhas: ['agenda', ''], destino: 'universidade_vida' },
  { nome: 'troca de setor visível escolhida', setor: 'capacitacao_destino', rotulo: 'Capacitação Destino', destino: 'agenda' },
]) {
  test(`retifica lançamento errado com motivo, confirmação e correção, mantendo o histórico (${scenario.nome})`, async ({ page, request }) => {
    if (scenario.setor === 'capacitacao_destino') {
      await page.addInitScript(() => { window.__E2E_HIDDEN_FEATURES__ = { capacitacaoDestino: false }; });
    }
    await resetHarness(request);
    const safety = await armBrowserSafety(page);
    const cors = { 'Access-Control-Allow-Origin': APP_URL, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
    const pessoa = { id: '00000000-0000-4000-8000-000000000077', nome: 'Pessoa sintética', arquivada: false };
    let rows: Record<string, unknown>[] = [{ id: '00000000-0000-4000-8000-000000000090', pessoa_id: pessoa.id, setor: scenario.setor, inicio: '2026-01-01', fim: null, encerrada_em: null, anulada_em: null, anulada_por: null, anulacao_motivo: null, retifica_id: null }];
    const posts: Record<string, unknown>[] = [];
    await page.route(url => url.origin === API_URL && url.pathname.startsWith('/responsabilidades'), async route => {
      const req = route.request();
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      const path = new URL(req.url()).pathname;
      if (path === '/responsabilidades/capacidades') return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ escrita_habilitada: true, retificacao_disponivel: true }) });
      if (req.method() === 'POST' && path.endsWith('/retificar')) {
        const input = req.postDataJSON(); posts.push(input);
        const anulada = { ...rows[0], anulada_em: '2026-10-21T12:00:00Z', anulada_por: '00000000-0000-4000-8000-000000000001', anulacao_motivo: input.motivo };
        const correcao = { id: '00000000-0000-4000-8000-000000000091', ...input.correcao, encerrada_em: null, anulada_em: null, anulada_por: null, anulacao_motivo: null, retifica_id: '00000000-0000-4000-8000-000000000090' };
        rows = [anulada, correcao];
        return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ anulada, correcao }) });
      }
      await route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(rows) });
    });
    await page.route(url => url.origin === API_URL && /^\/contacts(?:\/|$)/.test(url.pathname), async route => {
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      await route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(new URL(route.request().url()).pathname.endsWith('/lookup') ? { items: [pessoa], total: 1, page: 1, pageSize: 25 } : pessoa) });
    });
    await loginThroughUi(page);
    await page.goto('/#responsabilidades');
    await page.getByRole('button', { name: 'Retificar', exact: true }).click();
    await expect(page.getByRole('heading', { name: `Retificar · ${scenario.rotulo}` })).toBeFocused();
    await page.getByLabel('Motivo (obrigatório)').fill('Lançamento na Pessoa errada');
    await page.getByRole('button', { name: 'Confirmar retificação' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Confirme a retificação' })).toBeVisible();
    expect(posts).toEqual([]);
    await page.getByLabel('Registrar a correção agora (opcional)').check();
    const setor = page.locator('#atribuir-setor');
    if (scenario.setor === 'universidade_vida') {
      await expect(setor).toHaveValue('');
      await expect(setor.locator('option:checked')).toHaveText('Manter setor atual');
      await expect(setor.locator('option[value="universidade_vida"], option[value="capacitacao_destino"]')).toHaveCount(0);
      await expect(page.getByText('Universidade da Vida', { exact: true })).toHaveCount(0);
      for (const escolha of scenario.escolhas ?? []) await setor.selectOption(escolha);
    } else {
      await expect(setor).toHaveValue(scenario.setor);
      if (scenario.destino !== scenario.setor) await setor.selectOption(scenario.destino);
    }
    await page.getByRole('button', { name: 'Pessoa sintética', exact: true }).click();
    await page.getByLabel('Confirmo que este lançamento está errado e deve ser anulado.').check();
    await page.getByRole('button', { name: 'Confirmar retificação' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Retificação registrada' })).toBeVisible();
    expect(posts).toEqual([{ motivo: 'Lançamento na Pessoa errada', correcao: { pessoa_id: pessoa.id, setor: scenario.destino, inicio: '2026-01-01', fim: null } }]);
    await expect(page.getByRole('article')).toHaveCount(2);
    const anuladaCard = page.getByRole('article').nth(0);
    const correcaoCard = page.getByRole('article').nth(1);
    await expect(anuladaCard).toContainText('Anulada');
    await expect(anuladaCard).toContainText('Motivo: Lançamento na Pessoa errada');
    await expect(anuladaCard.getByRole('button')).toHaveCount(0);
    await expect(correcaoCard).toContainText('Corrige lançamento anulado');
    await expect(correcaoCard).toContainText('Vigente');
    await expectCleanBrowser(safety);
  });
}
test('escrita fechada mostra a marca de anulação sem oferecer retificar nem gravar', async ({ page, request }) => {
  await resetHarness(request);
  const safety = await armBrowserSafety(page);
  const cors = { 'Access-Control-Allow-Origin': APP_URL, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
  const posts: string[] = [];
  const anulada = { id: '00000000-0000-4000-8000-000000000092', pessoa_id: '00000000-0000-4000-8000-000000000077', setor: 'agenda', inicio: '2026-01-01', fim: null, encerrada_em: null, anulada_em: '2026-10-21T12:00:00Z', anulada_por: '00000000-0000-4000-8000-000000000001', anulacao_motivo: 'Lançamento na Pessoa errada', retifica_id: null };
  await page.route(url => url.origin === API_URL && url.pathname.startsWith('/responsabilidades'), async route => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (req.method() === 'POST') { posts.push(req.url()); return route.fulfill({ status: 503, headers: cors, contentType: 'application/json', body: '{"detail":"fechado"}' }); }
    const body = new URL(req.url()).pathname === '/responsabilidades/capacidades' ? { escrita_habilitada: false, retificacao_disponivel: false } : [anulada];
    await route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.route(url => url.origin === API_URL && /^\/contacts(?:\/|$)/.test(url.pathname), async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    await route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ id: anulada.pessoa_id, nome: 'Pessoa sintética', arquivada: false }) });
  });
  await loginThroughUi(page);
  await page.goto('/#responsabilidades');
  await expect(page.getByRole('article')).toContainText('Anulada em 21/10/2026');
  await expect(page.getByRole('article')).toContainText('Motivo: Lançamento na Pessoa errada');
  await expect(page.getByRole('article').getByRole('button')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retificar', exact: true })).toHaveCount(0);
  expect(posts).toEqual([]);
  await expectCleanBrowser(safety);
});
