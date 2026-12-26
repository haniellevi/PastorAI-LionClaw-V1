// @vitest-environment jsdom
/**
 * CAP58c E2 — AvaliacaoPanel pela tabela §3.3 do contrato v1 (provisório).
 * Respostas simuladas e sintéticas; a leitura do contrato usa o parser real.
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionExpiredError } from '@/lib/api';
import { ApiError } from '@/lib/dashboard-api';
import { decisaoV1Sintetica, detalheAntigoSintetico, detalheV1Sintetico } from '@/lib/enviar-detalhe.test-fixtures';
import type { MotivoEscrita } from '@/lib/enviar-detalhe';
import { AvaliacaoPanel } from './AvaliacaoPanel';

const api = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn(), escondidas: new Set<string>() }));
vi.mock('@/lib/enviar-api', () => ({ getAvaliacao: api.read, postAvaliacao: api.save }));
vi.mock('@/lib/hidden-features', () => ({ isHidden: (parte: string) => api.escondidas.has(parte) }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let cleanup = () => {};
afterEach(() => { cleanup(); vi.resetAllMocks(); api.escondidas.clear(); });

async function render(onExpired = vi.fn()) {
  const el = document.createElement('div'); document.body.append(el);
  const root = createRoot(el);
  cleanup = () => { act(() => root.unmount()); el.remove(); };
  await act(async () => root.render(<AvaliacaoPanel pessoaId="synthetic" token="fake" onExpired={onExpired} />));
  return el;
}
const text = (el: HTMLElement) => el.textContent ?? '';
function setReason(el: HTMLElement, value: string) {
  const reason = el.querySelector('textarea')!;
  act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(reason, value); reason.dispatchEvent(new Event('input', { bubbles: true })); });
}
function choose(el: HTMLElement, value: string) {
  const select = el.querySelector('select')!;
  act(() => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
}
/** Nunca "Apto" isolado; "não apto" só pode vir de decisão registrada. */
function expectNoAptidaoInferida(el: HTMLElement) {
  expect(text(el)).not.toMatch(/\bApto\b/);
  expect(text(el)).not.toMatch(/Aptidão registrada/);
}
const habilitada = (opcoes: ('nao_apto' | 'reconhecer_legado' | 'retificar_para_confirmacao')[]) => ({ estado: 'habilitada' as const, motivo: null, opcoes });
const naoApto = decisaoV1Sintetica({ id: 'd-1', ordem: 7, motivo: 'Motivo sintético anterior', criada_em: '2026-12-01T12:00:00Z' });
const vigenteDe = (d: typeof naoApto) => ({ id: d.id, decisao: d.decisao, origem: d.origem, tipo: d.tipo, criada_em: d.criada_em });

describe('estados de carregamento e erro', () => {
  it('carregando mostra status sem formulário', async () => {
    api.read.mockReturnValue(new Promise(() => {}));
    const el = await render();
    expect(el.querySelector('[role="status"]')?.textContent).toBe('Carregando decisões…');
    expect(el.querySelector('form')).toBeNull();
  });

  it('401 expira a sessão sem formulário', async () => {
    api.read.mockRejectedValue(new SessionExpiredError());
    const onExpired = vi.fn();
    const el = await render(onExpired);
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(el.querySelector('form')).toBeNull();
  });

  it.each([403, 422])('%s mostra alerta com o detail, sem formulário nem repetir', async status => {
    api.read.mockRejectedValue(new ApiError(status, `Detalhe sintético ${status}`));
    const el = await render();
    expect(el.querySelector('[role="alert"]')?.textContent).toBe(`Detalhe sintético ${status}`);
    expect(el.querySelector('form')).toBeNull();
    expect(text(el)).not.toContain('Repetir consulta');
  });

  it('404 do detalhe é erro como hoje: não deduz indisponibilidade nem aptidão', async () => {
    api.read.mockRejectedValue(new ApiError(404, 'Not Found'));
    const el = await render();
    expect(el.querySelector('[role="alert"]')?.textContent).toBe('Not Found');
    expect(text(el)).not.toMatch(/indispon/i);
    expect(text(el)).not.toContain('Repetir consulta');
    expect(el.querySelector('form')).toBeNull();
    expectNoAptidaoInferida(el);
  });

  it.each([
    ['5xx', () => new ApiError(503, 'Falha sintética 503')],
    ['rede', () => new TypeError('Failed to fetch')],
  ])('%s mostra alerta e Repetir consulta, que recarrega', async (_n, error) => {
    api.read.mockRejectedValueOnce(error()).mockResolvedValueOnce(detalheV1Sintetico());
    const el = await render();
    expect(el.querySelector('[role="alert"]')).not.toBeNull();
    expect(el.querySelector('form')).toBeNull();
    const retry = [...el.querySelectorAll('button')].find(b => b.textContent === 'Repetir consulta')!;
    await act(async () => retry.click());
    expect(api.read).toHaveBeenCalledTimes(2);
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(text(el)).toContain('Nenhuma decisão pastoral registrada.');
  });
});

describe('formato não reconhecido', () => {
  it.each([
    ['contrato antigo da main', detalheAntigoSintetico],
    ['contrato antigo com apto_lider=true e legado', { ...detalheAntigoSintetico, apto_lider: true, origem: 'legado' }],
    ['outro contrato', { ...detalheV1Sintetico({ escrita: habilitada(['nao_apto']) }), contrato: 'enviar-detalhe-v9' }],
  ])('%s: sem formulário e nada mostrado como aptidão', async (_n, raw) => {
    api.read.mockResolvedValue(raw);
    const el = await render();
    expect(text(el)).toContain('Formato de avaliação não reconhecido nesta versão; nada é mostrado como aptidão.');
    expect(el.querySelector('form')).toBeNull();
    expect(text(el)).not.toMatch(/não apto/i);
    expect(text(el)).not.toContain('Indicação administrativa');
    expectNoAptidaoInferida(el);
    expect(api.save).not.toHaveBeenCalled();
  });
});

describe('contrato v1', () => {
  it('sem decisões: nenhuma decisão, UV e CD não informadas e sem indicação; apto_lider=false nunca vira não apto', async () => {
    api.read.mockResolvedValue(detalheV1Sintetico());
    const el = await render();
    expect(el.querySelector('h4')?.textContent).toBe('Decisões pastorais (sem verificação de formação)');
    expect(text(el)).not.toContain('Decisão pastoral registrada');
    expect(text(el)).toContain('Nenhuma decisão pastoral registrada.');
    for (const c of ['UV: não informada', 'CD: não informada']) expect(text(el)).toContain(c);
    expect(text(el)).toContain('Sem indicação administrativa');
    expect(text(el)).toContain('sem efeito na liderança');
    expect(text(el)).not.toMatch(/não apto/i);
    expectNoAptidaoInferida(el);
  });

  it.each([
    ['sem a marca', false, 'Reencontro: não marcado', 'Sem indicação administrativa'],
    ['com a marca', true, 'Reencontro: marcado pelo administrador', 'Indicação administrativa: sim (não comprova formação)'],
  ])('%s do administrador: só a linha do Reencontro acompanha; UV e CD seguem não informadas', async (_n, apto_lider, reencontro, indicacao) => {
    api.read.mockResolvedValue(detalheV1Sintetico({ indicacao_administrativa: { apto_lider, prova_formacao: false, quem_altera: 'admin' } }));
    const el = await render();
    const criterios = [...el.querySelectorAll('ul[aria-label="Critérios de formação"] > li')].map(li => li.textContent);
    expect(criterios).toEqual(['UV: não informada', 'CD: não informada', reencontro]);
    expect(text(el)).toContain(indicacao);
    expect(text(el)).toContain('Nenhuma decisão pastoral registrada.');
    expectNoAptidaoInferida(el);
  });

  it('com UV e CD escondidas, oculta os critérios sem conceder aptidão e devolve quando voltam a ficar visíveis', async () => {
    api.escondidas.add('universidadeVida').add('capacitacaoDestino');
    api.read.mockResolvedValue(detalheV1Sintetico({ indicacao_administrativa: { apto_lider: false, prova_formacao: false, quem_altera: 'admin' } }));
    const el = await render();
    const criterios = [...el.querySelectorAll('ul[aria-label="Critérios de formação"] > li')].map(li => li.textContent);
    expect(criterios).toEqual(['Reencontro: não marcado']);
    expect(text(el)).not.toContain('UV:');
    expect(text(el)).not.toContain('CD:');
    expect(text(el)).toContain('Sem indicação administrativa');
    expect(text(el)).toContain('Nenhuma decisão pastoral registrada.');
    expect(text(el)).toContain('Registro de decisões ainda não liberado.');
    expectNoAptidaoInferida(el);
    expect(el.querySelector('form')).toBeNull();

    cleanup();
    api.escondidas.delete('universidadeVida');
    const elSoUv = await render();
    expect([...elSoUv.querySelectorAll('ul[aria-label="Critérios de formação"] > li')].map(li => li.textContent))
      .toEqual(['UV: não informada', 'Reencontro: não marcado']);

    cleanup();
    api.escondidas.clear();
    const elTodas = await render();
    expect([...elTodas.querySelectorAll('ul[aria-label="Critérios de formação"] > li')].map(li => li.textContent))
      .toEqual(['UV: não informada', 'CD: não informada', 'Reencontro: não marcado']);
  });

  it('com decisões: lista por ordem com rótulo exato do tipo e retificação ligada, nunca "Apto"', async () => {
    const confirmacao = decisaoV1Sintetica({ id: 'd-2', ordem: 9, decisao: 'apto', origem: 'legado', tipo: 'confirma_indicacao_administrativa', motivo: 'Motivo sintético de correção', retifica_avaliacao_id: 'd-1', criada_em: '2026-12-03T12:00:00Z' });
    api.read.mockResolvedValue(detalheV1Sintetico({ indicacao_administrativa: { apto_lider: true, prova_formacao: false, quem_altera: 'admin' }, decisoes: [naoApto, confirmacao], decisao_vigente: vigenteDe(confirmacao) }));
    const el = await render();
    const items = [...el.querySelectorAll('ol > li')].map(li => li.textContent ?? '');
    expect(items).toHaveLength(2);
    expect(items[0]).toContain('Confirmou a indicação administrativa (não comprova formação)');
    expect(items[0]).toContain('Corrige a decisão de 01/12/2026');
    expect(items[1]).toContain('Não apto neste momento (decisão pastoral)');
    expect(items[1]).toContain('Autor sintético');
    expect(text(el)).toContain('Última decisão pastoral: Confirmou a indicação administrativa (não comprova formação)');
    expectNoAptidaoInferida(el);
  });

  it('divergência visível: indicação sim e última decisão não apto, lado a lado', async () => {
    api.read.mockResolvedValue(detalheV1Sintetico({ indicacao_administrativa: { apto_lider: true, prova_formacao: false, quem_altera: 'admin' }, decisoes: [naoApto], decisao_vigente: vigenteDe(naoApto) }));
    const el = await render();
    expect(text(el)).toContain('Indicação administrativa: sim (não comprova formação)');
    expect(text(el)).toContain('Última decisão pastoral: Não apto neste momento (decisão pastoral)');
  });

  it('apto_lider=true sem decisão: indicação sim e opções exatamente as do servidor', async () => {
    api.read.mockResolvedValue(detalheV1Sintetico({ indicacao_administrativa: { apto_lider: true, prova_formacao: false, quem_altera: 'admin' }, escrita: habilitada(['nao_apto', 'reconhecer_legado']) }));
    const el = await render();
    expect(text(el)).toContain('Indicação administrativa: sim (não comprova formação)');
    const options = [...el.querySelectorAll('option')].map(o => [o.value, o.textContent]);
    expect(options).toEqual([['nao_apto', 'Registrar: não apto neste momento'], ['reconhecer_legado', 'Reconhecer indicação administrativa existente']]);
    expectNoAptidaoInferida(el);
  });

  it.each([
    ['arquivada', { arquivada: true, csim: false }, 'Pessoa arquivada: não recebe novas decisões.'],
    ['CSIM', { arquivada: false, csim: true }, 'Pessoa CSIM: não recebe novas decisões.'],
  ])('pessoa %s: histórico visível e sem formulário, mesmo com escrita habilitada', async (_n, flags, aviso) => {
    api.read.mockResolvedValue(detalheV1Sintetico({ pessoa: { id: 'synthetic', nome: 'Pessoa sintética', ...flags }, decisoes: [naoApto], decisao_vigente: vigenteDe(naoApto), escrita: habilitada(['nao_apto']) }));
    const el = await render();
    expect(text(el)).toContain(aviso);
    expect(text(el)).toContain('Motivo sintético anterior');
    expect(el.querySelector('form')).toBeNull();
  });

  it.each<[MotivoEscrita, string]>([
    ['capacidade_desligada', 'Registro de decisões ainda não liberado.'],
    ['autoavaliacao', 'Não é permitido registrar decisão sobre a própria pessoa.'],
    ['sem_vinculo_pessoa', 'Vincule seu usuário a uma pessoa da igreja para registrar decisões.'],
    ['autor_de_solicitacao_pendente', 'Autor de solicitação pendente não pode registrar decisão sobre esta pessoa.'],
    ['pessoa_arquivada', 'Pessoa arquivada: não recebe novas decisões.'],
    ['pessoa_csim', 'Pessoa CSIM: não recebe novas decisões.'],
  ])('escrita fechada (%s): aviso neutro e sem formulário', async (motivo, aviso) => {
    api.read.mockResolvedValue(detalheV1Sintetico({ escrita: { estado: 'fechada', motivo, opcoes: [] } }));
    const el = await render();
    expect(text(el)).toContain(aviso);
    expect(el.querySelector('form')).toBeNull();
    expect(api.save).not.toHaveBeenCalled();
  });
});

describe('registro (só com escrita habilitada pelo servidor; POST simulado)', () => {
  it.each([
    ['nao_apto', detalheV1Sintetico({ escrita: habilitada(['nao_apto']) }), { decisao: 'nao_apto', origem: 'avaliacao' }],
    ['reconhecer_legado', detalheV1Sintetico({ indicacao_administrativa: { apto_lider: true, prova_formacao: false, quem_altera: 'admin' }, escrita: habilitada(['nao_apto', 'reconhecer_legado']) }), { decisao: 'apto', origem: 'legado' }],
    ['retificar_para_confirmacao', detalheV1Sintetico({ indicacao_administrativa: { apto_lider: true, prova_formacao: false, quem_altera: 'admin' }, decisoes: [naoApto], decisao_vigente: vigenteDe(naoApto), escrita: habilitada(['nao_apto', 'retificar_para_confirmacao']) }), { decisao: 'apto', origem: 'legado', retifica_avaliacao_id: 'd-1' }],
  ] as const)('%s envia o corpo do contrato e recarrega o detalhe', async (opcao, detalhe, corpo) => {
    api.read.mockResolvedValue(detalhe); api.save.mockResolvedValue({});
    const el = await render();
    choose(el, opcao);
    setReason(el, '  Motivo sintético  ');
    await act(async () => el.querySelector('form')!.requestSubmit());
    expect(api.save).toHaveBeenCalledTimes(1);
    const body = api.save.mock.calls[0]![2];
    expect(body).toEqual({ id: expect.any(String), motivo: 'Motivo sintético', ...corpo });
    expect(api.read).toHaveBeenCalledTimes(2);
    expect(text(el)).toContain('Decisão registrada. A liderança atual foi preservada.');
  });

  it.each([
    ['5xx', () => new ApiError(503, 'Falha sintética 503')],
    ['rede', () => new TypeError('Failed to fetch')],
  ])('POST bem-sucedido e releitura com falha (%s): registro confirmado, erro de consulta e Repetir só refaz o GET', async (_n, error) => {
    api.read.mockResolvedValueOnce(detalheV1Sintetico({ escrita: habilitada(['nao_apto']) }))
      .mockRejectedValueOnce(error())
      .mockResolvedValueOnce(detalheV1Sintetico({ decisoes: [naoApto], decisao_vigente: vigenteDe(naoApto) }));
    api.save.mockResolvedValue({});
    const el = await render();
    setReason(el, 'Motivo sintético');
    await act(async () => el.querySelector('form')!.requestSubmit());
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[role="status"]')?.textContent).toBe('Decisão registrada. A liderança atual foi preservada.');
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('A decisão foi registrada, mas não foi possível atualizar a consulta das decisões');
    expect(el.querySelector('form')).toBeNull();
    const retry = [...el.querySelectorAll('button')].find(b => b.textContent === 'Repetir consulta')!;
    expect(retry).toBeDefined();
    await act(async () => retry.click());
    expect(api.read).toHaveBeenCalledTimes(3);
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(text(el)).toContain('Última decisão pastoral: Não apto neste momento (decisão pastoral)');
  });

  it('falha do POST continua erro de registro, sem Repetir consulta nem releitura', async () => {
    api.read.mockResolvedValue(detalheV1Sintetico({ escrita: habilitada(['nao_apto']) }));
    api.save.mockRejectedValue(new ApiError(422, 'Recusa sintética 422'));
    const el = await render();
    setReason(el, 'Motivo sintético');
    await act(async () => el.querySelector('form')!.requestSubmit());
    expect(el.querySelector('[role="alert"]')?.textContent).toBe('Recusa sintética 422');
    expect(text(el)).not.toContain('Decisão registrada');
    expect(text(el)).not.toContain('Repetir consulta');
    expect(api.read).toHaveBeenCalledTimes(1);
    expect(el.querySelector('form')).not.toBeNull();
  });

  it('motivo é obrigatório, limitado a 300 e orientado contra dado sensível', async () => {
    api.read.mockResolvedValue(detalheV1Sintetico({ escrita: habilitada(['nao_apto']) }));
    const el = await render();
    const reason = el.querySelector('textarea')!;
    expect(reason.required).toBe(true);
    expect(reason.maxLength).toBe(300);
    const hint = document.getElementById(reason.getAttribute('aria-describedby')!);
    expect(hint?.textContent).toContain('Não escreva dado de saúde, família ou outro dado sensível.');
    setReason(el, '   ');
    await act(async () => el.querySelector('form')!.requestSubmit());
    expect(api.save).not.toHaveBeenCalled();
  });

  it('reenvio após falha incerta reusa o mesmo id; após recarga não reconhecida, some o formulário', async () => {
    api.read.mockResolvedValueOnce(detalheV1Sintetico({ escrita: habilitada(['nao_apto']) })).mockResolvedValue(detalheAntigoSintetico);
    api.save.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue({});
    const el = await render();
    setReason(el, 'Motivo sintético');
    await act(async () => el.querySelector('form')!.requestSubmit());
    await act(async () => el.querySelector('form')!.requestSubmit());
    expect(api.save.mock.calls[0]![2].id).toBe(api.save.mock.calls[1]![2].id);
    expect(el.querySelector('form')).toBeNull();
    expect(text(el)).toContain('Formato de avaliação não reconhecido nesta versão');
  });
});

describe('conflito ao registrar (409)', () => {
  const conflito = () => new ApiError(409, 'Outra decisão sobre esta pessoa acabou de ser registrada. Atualize a página e confira o histórico antes de registrar de novo.');
  const indicada = { indicacao_administrativa: { apto_lider: true, prova_formacao: false, quem_altera: 'admin' } } as const;
  const comOutraDecisao = { decisoes: [naoApto], decisao_vigente: vigenteDe(naoApto) };
  const enviar = (el: HTMLElement) => act(async () => el.querySelector('form')!.requestSubmit());

  it('relê o histórico, mantém o motivo e repete com o mesmo identificador', async () => {
    api.read.mockResolvedValueOnce(detalheV1Sintetico({ escrita: habilitada(['nao_apto']) }))
      .mockResolvedValue(detalheV1Sintetico({ ...comOutraDecisao, escrita: habilitada(['nao_apto']) }));
    api.save.mockRejectedValueOnce(conflito()).mockResolvedValue({});
    const el = await render();
    setReason(el, 'Motivo sintético');
    await enviar(el);
    expect(api.read).toHaveBeenCalledTimes(2);
    expect(text(el)).toContain('Última decisão pastoral: Não apto neste momento (decisão pastoral)');
    expect(text(el)).toContain('Histórico de decisões (1)');
    expect(el.querySelector('textarea')!.value).toBe('Motivo sintético');
    const aviso = el.querySelector('[role="alert"]')?.textContent ?? '';
    expect(aviso).toContain('Confira o histórico antes de registrar de novo');
    // Recarregar a página apagaria o motivo digitado.
    expect(aviso).not.toContain('Atualize a página');
    expect(text(el)).not.toContain('Decisão registrada.');

    await enviar(el);
    expect(api.save).toHaveBeenCalledTimes(2);
    expect(api.save.mock.calls[1]![2]).toEqual(api.save.mock.calls[0]![2]);
  });

  it('opção que deixou de valer pede nova escolha, sem trocar a decisão sozinha', async () => {
    api.read.mockResolvedValueOnce(detalheV1Sintetico({ ...indicada, escrita: habilitada(['nao_apto', 'reconhecer_legado']) }))
      .mockResolvedValue(detalheV1Sintetico({ ...indicada, ...comOutraDecisao, escrita: habilitada(['nao_apto', 'retificar_para_confirmacao']) }));
    api.save.mockRejectedValueOnce(conflito()).mockResolvedValue({});
    const el = await render();
    choose(el, 'reconhecer_legado');
    setReason(el, 'Motivo sintético');
    await enviar(el);
    expect(el.querySelector('select')!.value).toBe('');
    await enviar(el);
    expect(api.save).toHaveBeenCalledTimes(1);

    choose(el, 'retificar_para_confirmacao');
    await enviar(el);
    expect(api.save.mock.calls[1]![2]).toEqual({ id: expect.any(String), decisao: 'apto', origem: 'legado', motivo: 'Motivo sintético', retifica_avaliacao_id: 'd-1' });
  });

  it('se a releitura falhar, só libera repetir depois de consultar de novo, com o motivo preservado', async () => {
    api.read.mockResolvedValueOnce(detalheV1Sintetico({ escrita: habilitada(['nao_apto']) }))
      .mockRejectedValueOnce(new ApiError(503, 'Falha sintética 503.'))
      .mockResolvedValue(detalheV1Sintetico({ ...comOutraDecisao, escrita: habilitada(['nao_apto']) }));
    api.save.mockRejectedValueOnce(conflito());
    const el = await render();
    setReason(el, 'Motivo sintético');
    await enviar(el);
    expect(el.querySelector('form')).toBeNull();
    expect(el.querySelector('[role="alert"]')?.textContent).toMatch(/: Falha sintética 503\.$/);
    await act(async () => [...el.querySelectorAll('button')].find(b => b.textContent === 'Repetir consulta')!.click());
    expect(text(el)).toContain('Histórico de decisões (1)');
    expect(el.querySelector('textarea')!.value).toBe('Motivo sintético');
    expect(api.save).toHaveBeenCalledTimes(1);
  });

  it('sessão vencida na releitura encerra a sessão', async () => {
    api.read.mockResolvedValueOnce(detalheV1Sintetico({ escrita: habilitada(['nao_apto']) }))
      .mockRejectedValueOnce(new SessionExpiredError());
    api.save.mockRejectedValueOnce(conflito());
    const onExpired = vi.fn();
    const el = await render(onExpired);
    setReason(el, 'Motivo sintético');
    await enviar(el);
    expect(onExpired).toHaveBeenCalledTimes(1);
  });
});

describe('a ficha pede para reler (a marca do Reencontro mudou ao lado)', () => {
  const detalhe = (apto_lider: boolean) => detalheV1Sintetico({
    indicacao_administrativa: { apto_lider, prova_formacao: false, quem_altera: 'admin' }, escrita: habilitada(['nao_apto']),
  });
  async function montar() {
    const el = document.createElement('div'); document.body.append(el);
    const root = createRoot(el);
    cleanup = () => { act(() => root.unmount()); el.remove(); };
    const onExpired = vi.fn();
    const ler = (reloadToken: number) => act(async () => root.render(<AvaliacaoPanel pessoaId="synthetic" token="fake" onExpired={onExpired} reloadToken={reloadToken} />));
    await ler(0);
    return { el, reler: () => ler(1) };
  }

  it('mostra a indicação nova e mantém o motivo já digitado', async () => {
    api.read.mockResolvedValueOnce(detalhe(false)).mockResolvedValue(detalhe(true));
    const { el, reler } = await montar();
    setReason(el, 'Motivo sintético');
    await reler();
    expect(api.read).toHaveBeenCalledTimes(2);
    expect(text(el)).toContain('Indicação administrativa: sim (não comprova formação)');
    expect(el.querySelector('textarea')!.value).toBe('Motivo sintético');
  });

  it('se reler falhar, não deixa a indicação antiga à mostra e repetir recupera tudo', async () => {
    api.read.mockResolvedValueOnce(detalhe(false)).mockRejectedValueOnce(new ApiError(503, 'Falha sintética 503')).mockResolvedValue(detalhe(true));
    const { el, reler } = await montar();
    setReason(el, 'Motivo sintético');
    await reler();
    expect(text(el)).not.toContain('Sem indicação administrativa');
    expect(el.querySelector('[role="alert"]')?.textContent).toBe('Falha sintética 503');
    await act(async () => [...el.querySelectorAll('button')].find(b => b.textContent === 'Repetir consulta')!.click());
    expect(text(el)).toContain('Indicação administrativa: sim');
    expect(el.querySelector('textarea')!.value).toBe('Motivo sintético');
  });

  it('reler com sucesso apaga o erro da consulta que tinha falhado', async () => {
    api.read.mockRejectedValueOnce(new ApiError(503, 'Falha sintética 503')).mockResolvedValue(detalhe(true));
    const { el, reler } = await montar();
    await reler();
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(text(el)).toContain('Indicação administrativa: sim');
  });
});
