import { test, expect, type Route } from '@playwright/test';
import { API_URL, APP_URL, armBrowserSafety, expectCleanBrowser, loginThroughUi, resetHarness } from './support/helpers';

const versionId = '00000000-0000-4000-8000-000000000001';
const documentId = '00000000-0000-4000-8000-000000000002';
const userId = '00000000-0000-4000-8000-000000000003';
const cors = { 'Access-Control-Allow-Origin': APP_URL, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
const json = (route: Route, body: unknown) => route.fulfill({ headers: cors, contentType: 'application/json', body: JSON.stringify(body) });

test.beforeEach(async ({ request }) => { await resetHarness(request); });

test('admin cria, envia, revisa, publica, substitui e revoga com público explícito', async ({ page }) => {
  const safety = await armBrowserSafety(page);
  let state = ''; let current: string | null = null; let id = versionId;
  let content = ''; let audiences: string[] = []; let title = '';
  const history: object[] = [];
  await page.route(`${API_URL}/conhecimento/**`, async route => {
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: cors }); return; }
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'GET') {
      if (path === '/conhecimento/documentos') {
        const actions = state === 'rascunho' ? ['editar', 'enviar-revisao', 'revogar'] : state === 'em_revisao' ? ['revisar', 'publicar', 'revogar'] : state === 'publicada' ? ['editar', 'revogar'] : ['editar'];
        await json(route, { pode_criar: true, responsavel_id: userId, documentos: state ? [{ id: documentId, titulo: title, assunto: 'Institucional', vigente_id: current, versoes: [...history, { id, numero: history.length + 1, estado: state, publicos: audiences, criada_em: '2026-10-19T12:00:00Z', vigente: state === 'publicada', pode_ler: true, acoes: actions }] }] : [] });
      } else await json(route, { titulo: title, conteudo: content, origem: 'Manual institucional sintético', estado: state, publicos: audiences });
      return;
    }
    const input = route.request().postDataJSON();
    expect(input.operacao_id).toBeTruthy();
    if (path === '/conhecimento/documentos' || path.endsWith('/rascunhos')) {
      if (state) history.push({ id, numero: 1, estado: 'substituida', publicos: audiences, criada_em: '2026-10-19T12:00:00Z', vigente: false, pode_ler: true, acoes: [] });
      title = input.titulo ?? title; content = input.conteudo; audiences = input.publicos; id = input.versao_id; state = 'rascunho';
      expect(input.responsavel_id ?? userId).toBe(userId);
    } else if (path.endsWith('/enviar-revisao')) state = 'em_revisao';
    else if (path.endsWith('/publicar')) { expect(input.vigente_esperada_id).toBe(current); expect(input.publicos).toEqual(audiences); current = id; state = 'publicada'; }
    else if (path.endsWith('/revogar')) { current = null; state = 'revogada'; }
    // Exercise a delayed acknowledgement: the old open details must not be reused.
    if (path.endsWith("/revisar")) await new Promise(resolve => setTimeout(resolve, 500));
    await json(route, { documento_id: documentId, versao_id: id });
  });
  await loginThroughUi(page);
  await page.goto('/gestao#conhecimento');
  await page.getByRole('button', { name: 'Criar rascunho', exact: true }).click();
  await page.getByLabel('Título', { exact: true }).fill('Guia sintético de acolhimento');
  await page.getByLabel('Assunto', { exact: true }).fill('Institucional');
  await page.getByLabel('Origem oficial').fill('Manual institucional sintético');
  await page.getByLabel('Texto do documento').fill('Orientação oficial fictícia para acolhimento.');
  await page.getByLabel('Público institucional (inclui visitantes)', { exact: true }).check();
  await page.getByRole('button', { name: 'Salvar rascunho', exact: true }).click();
  await page.getByRole('button', { name: 'Enviar rascunho salvo para revisão' }).click();
  const article = page.getByRole('article');
  const expand = async () => {
    // Mutations unmount the list; wait for its replacement before inspecting details.
    await expect(page.locator(".conhecimento-screen")).toHaveAttribute("aria-busy", "false");
    await expect(article).toBeVisible();
    if (!await article.locator('details').evaluate(el => el.hasAttribute('open'))) await article.locator('summary').click();
  };
  await expand();
  await article.getByRole('button', { name: 'Registrar revisão', exact: true }).click();
  await page.getByRole('button', { name: 'Confirmar registrar revisão' }).click();
  await expand();
  await article.getByRole('button', { name: 'Aprovar e publicar', exact: true }).click();
  await expect(page.getByLabel('Documento selecionado')).toContainText('Público institucional');
  await page.getByRole('button', { name: 'Confirmar aprovar e publicar' }).click();
  await expect(article).toContainText('Versão vigente: versão 1');
  await expand();
  await article.getByRole('button', { name: 'Criar nova versão' }).click();
  await page.getByLabel('Texto do documento').fill('Segunda orientação oficial fictícia.');
  await page.getByRole('button', { name: 'Salvar rascunho', exact: true }).click();
  await page.getByRole('button', { name: 'Enviar rascunho salvo para revisão' }).click();
  await expand();
  await article.getByRole('button', { name: 'Aprovar e publicar', exact: true }).click();
  await page.getByRole('button', { name: 'Confirmar aprovar e publicar' }).click();
  await expect(article).toContainText('Versão vigente: versão 2');
  await expand();
  await article.getByRole('button', { name: 'Revogar versão', exact: true }).click();
  await page.getByRole('button', { name: 'Confirmar revogar versão' }).click();
  await expand();
  await expect(article).toContainText('Revogada');
  await article.getByRole('button', { name: 'Criar nova versão' }).click();
  await expect(page.getByLabel('Texto do documento')).toHaveValue('Segunda orientação oficial fictícia.');
  expectCleanBrowser(safety);
});

for (const tela of [{ nome: 'computador', width: 1366, height: 768 }, { nome: 'celular', width: 390, height: 844 }, { nome: 'celular pequeno', width: 360, height: 640 }]) {
  test(`${tela.nome}: motivo de não salvar fica à vista e nada do que foi digitado some`, async ({ page }) => {
    const safety = await armBrowserSafety(page);
    const falhas = ['sem rede', 'outra pessoa salvou antes', 'sessão vencida'];
    await page.route(`${API_URL}/conhecimento/**`, async route => {
      const recusa = (status: number, detail: string) => route.fulfill({ status, headers: cors, contentType: 'application/json', body: JSON.stringify({ detail }) });
      if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: cors }); return; }
      if (route.request().method() === 'GET' && falhas.length) { await json(route, { pode_criar: true, responsavel_id: userId, documentos: [] }); return; }
      const falha = falhas.shift();
      if (falha === 'sem rede') await route.abort('internetdisconnected');
      else if (falha === 'outra pessoa salvou antes') await recusa(409, 'A versão mudou; atualize o documento');
      else await recusa(401, 'Sessão inválida ou expirada');
    });
    await loginThroughUi(page);
    await page.setViewportSize({ width: tela.width, height: tela.height });
    await page.goto('/#conhecimento');
    await page.getByRole('button', { name: 'Criar rascunho', exact: true }).click();
    await page.getByLabel('Título', { exact: true }).fill('Guia sintético');
    await page.getByLabel('Assunto', { exact: true }).fill('Institucional');
    await page.getByLabel('Pastores', { exact: true }).check();
    const origem = page.getByLabel('Origem oficial'); const texto = page.getByLabel('Texto do documento');
    const salvar = page.getByRole('button', { name: 'Salvar rascunho', exact: true });
    await texto.fill('Texto longo digitado.');

    const motivo = page.getByText('Este campo só tem espaço. Escreva algo para salvar.');
    for (const [campo, valor] of [[origem, 'Manual sintético'], [texto, 'Texto longo digitado.']] as const) {
      await campo.fill('   ');
      await salvar.click();
      await expect(campo).toBeFocused(); await expect(motivo).toBeInViewport({ ratio: 1 });
      await campo.fill(valor);
      await expect(motivo).toHaveCount(0);
    }
    expect(falhas).toHaveLength(3);

    await salvar.click();
    const alerta = page.locator('.conhecimento-screen').getByRole('alert'); const repetir = page.getByRole('button', { name: 'Repetir operação' });
    await expect(alerta).toHaveText('Falha de conexão. Verifique sua internet e tente novamente.');
    await expect(alerta).toBeFocused(); await expect(alerta).toBeInViewport({ ratio: 1 }); await expect(repetir).toBeInViewport({ ratio: 1 });
    await expect(page.getByText('Não saia desta tela nem recarregue a página: o que você digitou só está aqui.')).toBeInViewport({ ratio: 1 });

    const nadaSumiu = async () => {
      await expect(alerta).toBeFocused(); await expect(alerta).toBeInViewport({ ratio: 1 });
      await expect(page.getByLabel('Título', { exact: true })).toHaveValue('Guia sintético');
      await expect(page.getByLabel('Assunto', { exact: true })).toHaveValue('Institucional');
      await expect(origem).toHaveValue('Manual sintético');
      await expect(texto).toHaveValue('Texto longo digitado.');
      await expect(page.getByLabel('Pastores', { exact: true })).toBeChecked();
    };
    await repetir.click();
    await expect(alerta).toContainText('Copie seu texto, no fim da página, antes de tocar em qualquer outro botão.');
    await nadaSumiu();

    await salvar.click();
    await expect(alerta).toHaveText('Sua sessão venceu e o rascunho não foi salvo. Copie seu texto, no fim da página, e só depois toque em Atualizar para entrar de novo.');
    await nadaSumiu();
    await page.getByRole('button', { name: 'Atualizar', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Entre na sua igreja' })).toBeVisible();
    const esperado = /^Failed to load resource: (net::ERR_INTERNET_DISCONNECTED|the server responded with a status of (409|401)\b)/;
    expect(safety.consoleErrors.filter(texto => esperado.test(texto))).toHaveLength(4);
    expectCleanBrowser({ ...safety, consoleErrors: safety.consoleErrors.filter(texto => !esperado.test(texto)) });
  });
}

test('link longo em Origem não alarga a leitura no celular', async ({ page }) => {
  const safety = await armBrowserSafety(page);
  const link = 'https://docs.google.com/document/d/1SinteticoSinteticoSinteticoSinteticoSintetico/edit?usp=sharing&ouid=000000000000000000000&rtpof=true&sd=true';
  await page.route(`${API_URL}/conhecimento/**`, async route => {
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: cors }); return; }
    if (new URL(route.request().url()).pathname.endsWith('/documentos')) await json(route, { pode_criar: false, responsavel_id: null, documentos: [{ id: documentId, titulo: 'Guia sintético', assunto: 'Institucional', vigente_id: null, vigente_numero: 1, versoes: [{ id: versionId, numero: 1, estado: 'publicada', publicos: [], criada_em: '2026-10-19T12:00:00Z', publicada_em: '2026-10-20T12:00:00Z', vigente: true, pode_ler: true, acoes: [] }] }] });
    else await json(route, { titulo: 'Guia sintético', assunto: 'Institucional', estado: 'publicada', conteudo: 'Texto oficial fictício.', origem: link, publicos: [] });
  });
  await loginThroughUi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#conhecimento');
  await page.getByText('Versões e histórico').click();
  await page.getByRole('button', { name: 'Ler versão 1' }).click();
  await expect(page.getByText(link)).toBeVisible();
  for (const width of [360, 390, 412]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.locator('.conhecimento-screen').evaluate(el => el.scrollWidth - el.clientWidth), `sobra em ${width}px`).toBe(0);
  }
  expectCleanBrowser(safety);
});

test('leitor em tela móvel busca trecho sem ações editoriais nem IDs visíveis', async ({ page }) => {
  const safety = await armBrowserSafety(page);
  await page.route(`${API_URL}/conhecimento/**`, async route => {
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: cors }); return; }
    expect(route.request().method()).toBe('GET');
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/documentos')) await json(route, { pode_criar: false, responsavel_id: null, documentos: [] });
    else if (path.endsWith('/busca')) await json(route, [{ titulo: 'Guia sintético', versao_id: versionId, trecho: 'Trecho oficial fictício para acolher.', secao: '', ordem: 1 }]);
    else await json(route, { titulo: 'Guia sintético', estado: 'publicada', conteudo: 'Texto oficial fictício.', origem: 'Manual', publicos: ['institucional_publico'] });
  });
  await loginThroughUi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#conhecimento');
  await expect(page.getByRole('heading', { name: 'Conhecimento oficial', level: 2 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Criar rascunho' })).toHaveCount(0);
  await page.getByLabel('Buscar nos documentos publicados').fill('acolher');
  await page.getByRole('button', { name: 'Buscar', exact: true }).click();
  await expect(page.getByText('Trecho oficial fictício para acolher.')).toBeVisible();
  await page.getByRole('button', { name: 'Guia sintético', exact: true }).click();
  await expect(page.getByLabel('Documento selecionado')).toBeFocused();
  await expect(page.getByText('Texto oficial fictício.')).toBeVisible();
  await expect(page.locator('body')).not.toContainText(versionId);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole('button', { name: 'Fechar documento' }).press('Enter');
  await expect(page.getByLabel('Documento selecionado')).toHaveCount(0);
  expectCleanBrowser(safety);
});

test('pastor retoma o envio após reload sem reler o rascunho ou receber publicação', async ({ page }) => {
  const safety = await armBrowserSafety(page);
  let sent = false;
  let reads = 0;
  await page.route(`${API_URL}/conhecimento/**`, async route => {
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: cors }); return; }
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST') {
      expect(path).toBe(`/conhecimento/documentos/${documentId}/enviar-revisao`);
      expect(route.request().postDataJSON().versao_id).toBe(versionId);
      sent = true;
      await json(route, { documento_id: documentId, versao_id: versionId });
    } else if (path.endsWith('/documentos')) {
      await json(route, { pode_criar: true, responsavel_id: userId, pagina: 1, tem_mais: false,
        pendentes: sent ? [] : [{ documento_id: documentId, versao_id: versionId }],
        documentos: sent ? [{ id: documentId, titulo: 'Proposta pastoral sintética', assunto: 'Institucional', vigente_id: null, vigente_numero: null,
          versoes: [{ id: versionId, numero: 1, estado: 'em_revisao', publicos: [], criada_em: '2026-10-19T12:00:00Z', vigente: false, pode_ler: true, acoes: ['editar', 'revisar'] }] }] : [],
      });
    } else { reads++; await json(route, {}); }
  });
  await loginThroughUi(page);
  await page.goto('/#conhecimento');
  await expect(page.getByRole('heading', { name: 'Rascunho pendente 1' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Rascunho pendente 1' })).toBeVisible();
  await expect(page.locator('body')).not.toContainText('Proposta pastoral sintética');
  await expect(page.locator('body')).not.toContainText(versionId);
  await page.getByRole('button', { name: 'Enviar rascunho salvo para revisão' }).click();
  await expect(page.getByRole('heading', { name: 'Proposta pastoral sintética' })).toBeVisible();
  await page.getByRole('article').locator('summary').click();
  await expect(page.getByRole('button', { name: 'Aprovar e publicar', exact: true })).toHaveCount(0);
  expect(reads).toBe(0);
  expectCleanBrowser(safety);
});
