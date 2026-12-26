// @vitest-environment jsdom
/**
 * CAP58c E2 — os dois callers reais do AvaliacaoPanel (Enviar e Contatos) pela
 * tabela §3.3. Painel e parser reais; só o transporte de `@/lib/enviar-api` é
 * simulado, com dados sintéticos. Nenhum POST sem `escrita.habilitada`.
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Contact } from '@/lib/contacts-api';
import { SessionExpiredError } from '@/lib/api';
import { decisaoV1Sintetica, detalheAntigoSintetico, detalheV1Sintetico } from '@/lib/enviar-detalhe.test-fixtures';

const m = vi.hoisted(() => ({ roles: ['pastor'] as string[], read: vi.fn(), save: vi.fn(), expire: vi.fn() }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ token: 'fake', user: { roles: m.roles }, expireSession: m.expire }) }));
vi.mock('@/lib/enviar-api', () => ({
  getAvaliacao: m.read, postAvaliacao: m.save,
  getEnviarPessoas: async () => ({ available: true, items: [], total: 0, page: 1, page_size: 25 }),
  getEnviarHistorico: async () => ({ available: true, items: [], total: 0, page: 1, page_size: 25 }),
}));
// Enviar: fora do recorte, isolados.
vi.mock('@/lib/multiplicacoes-api', () => ({ getMultiplicacoesList: async () => ({ pendentes: [], registradas: [] }) }));
vi.mock('@/lib/lookup-api', () => ({ fetchContactLookupPage: async () => ({ items: [{ id: 'synthetic', nome: 'Pessoa sintética' }], page: 1, pageSize: 25, total: 1 }), fetchCellLookupPage: vi.fn() }));
vi.mock('./AberturaForm', () => ({ AberturaForm: () => null }));
vi.mock('./NomeacaoForm', () => ({ NomeacaoForm: () => null }));
vi.mock('../minha-celula/MyRequestsList', () => ({ MyRequestsList: () => null }));
vi.mock('@/lib/hidden-features', () => ({ isHidden: () => false }));
// Contatos: lista sintética de uma pessoa.
const contato: Contact = {
  id: 'synthetic', nome: 'Pessoa sintética', telefone: '5500000000000', email: null, genero: null, tipo: 'membro', etapa: 'discipular',
  subetapa: null, acompanhamento: null, semInteresse: false, semInteresseMotivo: null, presencasCelula: 0, aceitouJesus: true,
  celulaId: null, liderId: null, aptoLider: true, liderDeCelula: false, arquivada: false,
};
vi.mock('@/lib/contacts-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/contacts-api')>()),
  fetchContactsPage: vi.fn(async () => ({ items: [contato], page: 1, pageSize: 50, total: 1 })),
  fetchContactDetail: vi.fn(async () => contato),
}));
vi.mock('@/lib/dashboard-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dashboard-api')>()),
  fetchCells: vi.fn(async () => ({ items: [], page: 1, pageSize: 100, total: 0 })),
}));
vi.mock('@/components/contacts/VisitCellSuggestions', () => ({ VisitCellSuggestions: () => null }));

const { ApiError } = await import('@/lib/dashboard-api');
const { EnviarScreen } = await import('./EnviarScreen');
const { ContatosScreen } = await import('@/components/contacts/ContatosScreen');
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let cleanup = () => {};
beforeEach(() => { m.roles = ['pastor']; });
afterEach(() => { cleanup(); vi.clearAllMocks(); m.read.mockReset(); m.save.mockReset(); });

async function flush() { for (let i = 0; i < 4; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); }); }
const click = (el: HTMLElement, match: (b: HTMLButtonElement) => boolean) => act(async () => [...el.querySelectorAll('button')].find(match)!.click());

/** Monta o caller e abre o painel da pessoa sintética. */
const callers = {
  Enviar: async () => {
    m.roles = ['pastor'];
    const el = document.createElement('div'); document.body.append(el); const root = createRoot(el);
    cleanup = () => { act(() => root.unmount()); el.remove(); };
    await act(async () => root.render(<EnviarScreen />)); await flush();
    await click(el, b => b.textContent === 'Pessoa sintética'); await flush();
    return el;
  },
  Contatos: async () => {
    m.roles = ['admin'];
    const el = document.createElement('div'); document.body.append(el); const root = createRoot(el);
    cleanup = () => { act(() => root.unmount()); el.remove(); };
    await act(async () => root.render(<ContatosScreen />)); await flush();
    await click(el, b => b.getAttribute('aria-label') === 'Abrir pessoa: Pessoa sintética'); await flush();
    return el;
  },
};
const panel = (el: HTMLElement) => el.querySelector<HTMLElement>('section[aria-label="Avaliação de aptidão à liderança"]')!;
const text = (el: HTMLElement) => panel(el).textContent ?? '';

describe.each(Object.keys(callers) as (keyof typeof callers)[])('caller %s', (caller) => {
  const open = callers[caller];

  it('contrato antigo (mesmo com aptoLider=true no cadastro): sem formulário e nada como aptidão', async () => {
    m.read.mockResolvedValue({ ...detalheAntigoSintetico, apto_lider: true, origem: 'legado' });
    const el = await open();
    expect(m.read).toHaveBeenCalledWith('fake', 'synthetic');
    expect(text(el)).toContain('Formato de avaliação não reconhecido nesta versão; nada é mostrado como aptidão.');
    expect(panel(el).querySelector('form')).toBeNull();
    expect(text(el)).not.toMatch(/não apto|\bApto\b|Indicação administrativa/i);
  });

  it('404 do detalhe: alerta como hoje, sem formulário nem indisponibilidade', async () => {
    m.read.mockRejectedValue(new ApiError(404, 'Not Found'));
    const el = await open();
    expect(panel(el).querySelector('[role="alert"]')?.textContent).toBe('Not Found');
    expect(text(el)).not.toMatch(/indispon|Repetir consulta/i);
    expect(panel(el).querySelector('form')).toBeNull();
  });

  it.each([403, 422])('%s: alerta com detail, sem formulário', async (status) => {
    m.read.mockRejectedValue(new ApiError(status, 'Acesso à coordenação indisponível'));
    const el = await open();
    expect(panel(el).querySelector('[role="alert"]')?.textContent).toBe('Acesso à coordenação indisponível');
    expect(panel(el).querySelector('form')).toBeNull();
  });

  it('5xx: alerta e Repetir consulta', async () => {
    m.read.mockRejectedValueOnce(new ApiError(500, 'Falha sintética')).mockResolvedValue(detalheV1Sintetico());
    const el = await open();
    expect(panel(el).querySelector('[role="alert"]')?.textContent).toBe('Falha sintética');
    await click(panel(el), b => b.textContent === 'Repetir consulta');
    expect(text(el)).toContain('Nenhuma decisão pastoral registrada.');
  });

  it('401: expira a sessão', async () => {
    m.read.mockRejectedValue(new SessionExpiredError());
    await open();
    expect(m.expire).toHaveBeenCalled();
  });

  it('v1 sem decisões e escrita fechada: critérios não informados, sem formulário e sem "não apto"', async () => {
    m.read.mockResolvedValue(detalheV1Sintetico());
    const el = await open();
    expect(text(el)).toContain('Nenhuma decisão pastoral registrada.');
    expect(text(el)).toContain('UV: não informada');
    expect(text(el)).toContain('Sem indicação administrativa');
    expect(text(el)).toContain('Registro de decisões ainda não liberado.');
    expect(text(el)).not.toMatch(/não apto|\bApto\b/i);
    expect(panel(el).querySelector('form')).toBeNull();
  });

  it('v1 com decisão vigente e indicação: rótulos exatos, sem "Apto"', async () => {
    const d = decisaoV1Sintetica();
    m.read.mockResolvedValue(detalheV1Sintetico({ indicacao_administrativa: { apto_lider: true, prova_formacao: false, quem_altera: 'admin' }, decisoes: [d], decisao_vigente: { id: d.id, decisao: d.decisao, origem: d.origem, tipo: d.tipo, criada_em: d.criada_em } }));
    const el = await open();
    expect(text(el)).toContain('Indicação administrativa: sim (não comprova formação)');
    expect(text(el)).toContain('Última decisão pastoral: Não apto neste momento (decisão pastoral)');
    expect(text(el)).not.toMatch(/\bApto\b/);
  });

  it('v1 pessoa arquivada: histórico e sem formulário', async () => {
    const d = decisaoV1Sintetica();
    m.read.mockResolvedValue(detalheV1Sintetico({ pessoa: { id: 'synthetic', nome: 'Pessoa sintética', arquivada: true, csim: false }, decisoes: [d], decisao_vigente: { id: d.id, decisao: d.decisao, origem: d.origem, tipo: d.tipo, criada_em: d.criada_em }, escrita: { estado: 'fechada', motivo: 'pessoa_arquivada', opcoes: [] } }));
    const el = await open();
    expect(text(el)).toContain('Pessoa arquivada: não recebe novas decisões.');
    expect(text(el)).toContain('Motivo sintético');
    expect(panel(el).querySelector('form')).toBeNull();
  });

  it('v1 habilitada: opções do servidor e POST simulado com o corpo do contrato', async () => {
    m.read.mockResolvedValue(detalheV1Sintetico({ indicacao_administrativa: { apto_lider: true, prova_formacao: false, quem_altera: 'admin' }, escrita: { estado: 'habilitada', motivo: null, opcoes: ['nao_apto', 'reconhecer_legado'] } }));
    m.save.mockResolvedValue({});
    const el = await open();
    expect([...panel(el).querySelectorAll('option')].map(o => o.value)).toEqual(['nao_apto', 'reconhecer_legado']);
    const reason = panel(el).querySelector('textarea')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(reason, 'Motivo sintético'); reason.dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => panel(el).querySelector('form')!.requestSubmit()); await flush();
    expect(m.save).toHaveBeenCalledWith('fake', 'synthetic', { id: expect.any(String), decisao: 'nao_apto', origem: 'avaliacao', motivo: 'Motivo sintético' });
  });

  it('v1 habilitada: POST simulado ok e releitura com falha mostram registro, erro de consulta e Repetir só com GET', async () => {
    m.read.mockResolvedValueOnce(detalheV1Sintetico({ escrita: { estado: 'habilitada', motivo: null, opcoes: ['nao_apto'] } }))
      .mockRejectedValueOnce(new ApiError(500, 'Falha sintética de consulta'))
      .mockResolvedValue(detalheV1Sintetico());
    m.save.mockResolvedValue({});
    const el = await open();
    const reason = panel(el).querySelector('textarea')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(reason, 'Motivo sintético'); reason.dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => panel(el).querySelector('form')!.requestSubmit()); await flush();
    expect(text(el)).toContain('Decisão registrada. A liderança atual foi preservada.');
    expect(panel(el).querySelector('[role="alert"]')?.textContent).toContain('Falha sintética de consulta');
    expect(panel(el).querySelector('form')).toBeNull();
    const reads = m.read.mock.calls.length;
    await click(panel(el), b => b.textContent === 'Repetir consulta'); await flush();
    expect(m.read.mock.calls.length).toBe(reads + 1);
    expect(m.save).toHaveBeenCalledTimes(1);
    expect(text(el)).toContain('Registro de decisões ainda não liberado.');
  });

  afterEach((ctx) => {
    // Só o caso com escrita habilitada pelo servidor pode enviar (POST simulado).
    if (!ctx.task.name.includes('habilitada')) expect(m.save).not.toHaveBeenCalled();
  });
});
