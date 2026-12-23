// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PainelConhecimento } from './ConhecimentoScreen';
import { ApiError } from '@/lib/dashboard-api';
import type { Painel } from '@/lib/conhecimento-api';
const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock('@/lib/conhecimento-api', async original => ({ ...await original<typeof import('@/lib/conhecimento-api')>(), conhecimento: mocks.api }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let dispose = () => {};
const doc = { id: 'internal-document', titulo: 'Orientação sintética', assunto: 'Institucional', vigente_id: 'internal-version', versoes: [{ id: 'internal-version', numero: 2, estado: 'publicada', publicos: ['institucional_publico'], criada_em: '2026-10-19T12:00:00Z', publicada_em: null, revisada_em: null, vigente: true, pode_ler: true, acoes: [] as string[] }] };
const panel = (edit = false): Painel => ({ pode_criar: edit, responsavel_id: edit ? 'internal-user' : null, documentos: [doc] });
beforeEach(() => { mocks.api.mockResolvedValue(panel()); });
afterEach(() => { dispose(); vi.resetAllMocks(); });
async function mount() {
 const el = document.createElement('div'); document.body.append(el); const root = createRoot(el);
 dispose = () => { act(() => root.unmount()); el.remove(); };
 await act(async () => root.render(<PainelConhecimento token="synthetic" onExpired={vi.fn()} />));
 async function click(label: string) {
   const button = [...el.querySelectorAll('button')].find(b => b.textContent === label);
   expect(button, label).toBeDefined(); await act(async () => button!.click());
 }
 async function input(selector: string, value: string) {
   const field = el.querySelector(selector) as HTMLInputElement;
   const proto = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
   field.focus();
   await act(async () => { Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value); field.dispatchEvent(new Event('input', { bubbles: true })); });
   expect(document.activeElement).toBe(field);
 }
 return { el, click, input };
}
it('leitor usa ações do servidor, texto seguro e nenhum ID visível', async () => {
 const { el, click } = await mount();
 expect(el.textContent).toContain('Versão vigente: versão 2');
 expect(el.textContent).not.toContain('Criar rascunho'); expect(el.textContent).not.toContain('internal-');
 mocks.api.mockResolvedValueOnce({ titulo: doc.titulo, conteudo: '<script>não executar</script>', origem: 'Manual aprovado', estado: 'publicada', publicos: ['institucional_publico'] });
 await click('Ler versão 2');
 expect(el.querySelector('script')).toBeNull(); expect(el.textContent).toContain('<script>não executar</script>');
 expect(document.activeElement?.getAttribute('aria-label')).toBe('Documento selecionado');
});
it('quem só lê não recebe aviso de público que o servidor escondeu', async () => {
 mocks.api.mockResolvedValue({ ...panel(), documentos: [{ ...doc, versoes: [{ ...doc.versoes[0]!, publicos: [] }] }] });
 const { el, click } = await mount();
 expect(el.textContent).toContain('Versão 2 · Publicada'); expect(el.textContent).not.toContain('Público-alvo');
 mocks.api.mockResolvedValueOnce({ titulo: doc.titulo, conteudo: 'Texto aprovado', origem: 'Manual aprovado', estado: 'publicada', publicos: [] });
 await click('Ler versão 2');
 expect(el.querySelector('.conhecimento-text')?.textContent).toBe('Texto aprovado'); expect(el.textContent).not.toContain('Público-alvo');
});
it('quem edita continua vendo o público do documento publicado na lista e na leitura', async () => {
 const publico = 'Público-alvo: Público institucional (inclui visitantes)';
 mocks.api.mockResolvedValue(panel(true));
 const { el, click } = await mount();
 expect(el.querySelector('article')?.textContent).toContain(publico);
 mocks.api.mockResolvedValueOnce({ titulo: doc.titulo, conteudo: 'Texto aprovado', origem: 'Manual aprovado', estado: 'publicada', publicos: ['institucional_publico'] });
 await click('Ler versão 2');
 expect(el.querySelector('.conhecimento-detail')?.textContent).toContain(publico);
});
it.each(['rascunho', 'em_revisao'])('quem edita versão sem público (%s) continua avisado do bloqueio na lista e na leitura', async estado => {
 const aviso = 'Público-alvo: Não definido — publicação bloqueada';
 mocks.api.mockResolvedValue({ ...panel(true), documentos: [{ ...doc, vigente_id: null, versoes: [{ ...doc.versoes[0]!, estado, publicos: [], vigente: false, acoes: ['editar'] }] }] });
 const { el, click } = await mount();
 expect(el.querySelector('article')?.textContent).toContain(aviso);
 mocks.api.mockResolvedValueOnce({ titulo: doc.titulo, conteudo: 'Texto em preparo', origem: 'Manual', estado, publicos: [] });
 await click('Ler versão 2');
 expect(el.querySelector('.conhecimento-detail')?.textContent).toContain(aviso);
});
it('busca mostra trecho e revalida a leitura de resultado revogado', async () => {
 const { el, click, input } = await mount();
 mocks.api.mockResolvedValueOnce([{ titulo: 'Resultado sintético', versao_id: 'result-internal', trecho: 'Trecho autorizado' }]);
 await input('#conhecimento-busca', 'orientação');
 await act(async () => el.querySelector('form')!.requestSubmit());
 expect(mocks.api).toHaveBeenLastCalledWith('synthetic', 'busca?q=orienta%C3%A7%C3%A3o', undefined, expect.any(AbortSignal));
 expect(el.textContent).toContain('Trecho autorizado'); expect(el.textContent).not.toContain('result-internal');
 mocks.api.mockRejectedValueOnce(new ApiError(404, 'Versão não encontrada'));
 await click('Resultado sintético');
 expect(el.querySelector('[role=alert]')?.textContent).toContain('Versão não encontrada'); expect(el.querySelector('.conhecimento-text')).toBeNull();
});
it('cria com responsável do servidor e envia recibo sem reler rascunho', async () => {
 mocks.api.mockResolvedValue(panel(true));
 const { el, click, input } = await mount(); await click('Criar rascunho');
 await input('#conhecimento-titulo', 'Título fictício'); await input('#conhecimento-assunto', 'Assunto');
 await input('#conhecimento-origem', 'Documento aprovado'); await input('#conhecimento-texto', 'Conteúdo fictício');
 mocks.api.mockResolvedValueOnce({ documento_id: 'new-doc', versao_id: 'new-version' }).mockResolvedValueOnce(panel(true));
 await act(async () => el.querySelector<HTMLFormElement>('.conhecimento-detail form')!.requestSubmit());
 const created = mocks.api.mock.calls.find(call => call[1] === 'documentos' && call[2]);
 expect(created?.[2]).toMatchObject({ titulo: 'Título fictício', conteudo: 'Conteúdo fictício', responsavel_id: 'internal-user', publicos: [] });
 expect(mocks.api.mock.calls.some(call => String(call[1]).startsWith('versoes/'))).toBe(false);
 mocks.api.mockResolvedValueOnce({}).mockResolvedValueOnce(panel(true)); await click('Enviar rascunho salvo para revisão');
 expect(mocks.api.mock.calls.some(call => call[1] === 'documentos/new-doc/enviar-revisao' && call[2].versao_id === 'new-version')).toBe(true);
});
it('confirma substituição com público e vigência e repete payload idempotente', async () => {
 const editable = panel(true); editable.documentos = [{ ...doc, versoes: [{ ...doc.versoes[0]!, estado: 'em_revisao', vigente: false, acoes: ['publicar'] }] }];
 mocks.api.mockResolvedValue(editable); const { el, click } = await mount();
 await click('Aprovar e publicar'); expect(el.textContent).toContain('substitui a versão vigente');
 expect(mocks.api.mock.calls.filter(c => c[2])).toHaveLength(0);
 mocks.api.mockRejectedValueOnce(new TypeError('offline')); await click('Confirmar aprovar e publicar');
 const failed = mocks.api.mock.calls.find(call => call[1].endsWith('/publicar'));
 expect(failed?.[2]).toMatchObject({ publicos: ['institucional_publico'], vigente_esperada_id: 'internal-version' });
 mocks.api.mockResolvedValueOnce({}).mockResolvedValueOnce(panel()); await click('Repetir operação');
 const attempts = mocks.api.mock.calls.filter(call => call[1].endsWith('/publicar')); expect(attempts[1]?.[2]).toEqual(attempts[0]?.[2]);
});
it('recusa por papel remove conteúdo e capacidades antigos', async () => {
 const editable = panel(true); editable.documentos = [{ ...doc, versoes: [{ ...doc.versoes[0]!, acoes: ['revogar'] }] }];
 mocks.api.mockResolvedValue(editable); const { el, click } = await mount(); await click('Revogar versão');
 mocks.api.mockRejectedValueOnce(new ApiError(403, 'Sem permissão editorial')).mockResolvedValueOnce({ pode_criar: false, responsavel_id: null, documentos: [] });
 await click('Confirmar revogar versão'); expect(el.textContent).not.toContain('Criar rascunho'); expect(el.textContent).not.toContain('Orientação sintética');
 expect(el.querySelector('[role=alert]')?.textContent).toContain('Sem permissão editorial');
});

it('substitui publicação restrita com texto novo sem consultar conteúdo não autorizado', async () => {
 const editable = panel(true);
 editable.documentos = [{ ...doc, versoes: [{ ...doc.versoes[0]!, pode_ler: false, acoes: ['editar', 'revogar'] }] }];
 mocks.api.mockResolvedValue(editable);
 const { el, click } = await mount();
 await click('Criar nova versão');
 expect(el.textContent).toContain('não tem acesso ao texto vigente');
 expect((el.querySelector('#conhecimento-texto') as HTMLTextAreaElement).value).toBe('');
 expect(mocks.api.mock.calls.some(call => String(call[1]).startsWith('versoes/'))).toBe(false);
});

it('retoma envio depois de recarregar sem revelar o rascunho nem seus IDs', async () => {
 mocks.api.mockResolvedValue({ pode_criar: true, responsavel_id: 'internal-user', documentos: [], pendentes: [{ documento_id: 'pending-doc', versao_id: 'pending-version' }] });
 const { el, click } = await mount();
 expect(el.textContent).toContain('Rascunho pendente 1');
 expect(el.textContent).not.toContain('pending-doc'); expect(el.textContent).not.toContain('pending-version');
 mocks.api.mockResolvedValueOnce({}).mockResolvedValueOnce(panel(true));
 await click('Enviar rascunho salvo para revisão');
 expect(mocks.api.mock.calls.some(call => call[1] === 'documentos/pending-doc/enviar-revisao' && call[2].versao_id === 'pending-version')).toBe(true);
 expect(mocks.api.mock.calls.some(call => String(call[1]).startsWith('versoes/'))).toBe(false);
});
it('carrega outra página e preserva versões já recebidas sem duplicar documentos', async () => {
 mocks.api.mockResolvedValue({ ...panel(), pagina: 1, tem_mais: true });
 const { el, click } = await mount();
 mocks.api.mockResolvedValueOnce({ ...panel(), documentos: [{ ...doc, versoes: [{ ...doc.versoes[0]!, id: 'older-version', numero: 1, estado: 'substituida', vigente: false, pode_ler: false }] }], pagina: 2, tem_mais: false });
 await click('Carregar mais documentos e versões');
 expect(el.querySelectorAll('article')).toHaveLength(1);
 expect(el.textContent).toContain('Versão 1'); expect(el.textContent).toContain('Versão 2');
 expect(el.textContent).not.toContain('Carregar mais documentos e versões');
});

it('exclui documento só com capacidade do servidor e confirmação explícita', async () => {
 const editable = panel(true); editable.documentos = [{ ...doc, pode_excluir: true, total_versoes: 25 }];
 mocks.api.mockResolvedValue(editable); const { el, click, input } = await mount();
 await click('Excluir documento');
 expect(el.textContent).toContain(doc.assunto);
 expect(el.textContent).toContain('25 versões');
 await click('Confirmar excluir documento');
 expect(mocks.api.mock.calls.filter(c => c[2])).toHaveLength(0);
 await input('#conhecimento-confirmar-titulo', 'Título errado');
 await click('Confirmar excluir documento');
 expect(mocks.api.mock.calls.filter(c => c[2])).toHaveLength(0);
 await input('#conhecimento-confirmar-titulo', doc.titulo);
 expect(el.textContent).toContain('Todas as versões e trechos serão apagados');
 expect(mocks.api.mock.calls.filter(c => c[2])).toHaveLength(0);
 mocks.api.mockResolvedValueOnce({ estado: 'concluido', versoes: 2, trechos: 3 }).mockResolvedValueOnce({ ...panel(), documentos: [] });
 await click('Confirmar excluir documento');
 expect(mocks.api.mock.calls.find(c => c[1].endsWith('/excluir'))?.[2]).toMatchObject({ confirmacao: 'EXCLUIR DOCUMENTO' });
 expect(el.textContent).not.toContain(doc.titulo);
});

// CAP20/21 F0: o backend publicado ainda não tem /conhecimento. Só o 404 das
// coleções sem id (primeira página de documentos e busca) vira indisponibilidade.
const UNAVAILABLE = 'Conhecimento oficial não está disponível nesta versão do servidor.';
const SEARCH_UNAVAILABLE = 'Busca indisponível nesta versão do servidor.';
const notFound = () => new ApiError(404, 'Not Found');
const statusText = (el: HTMLElement) => [...el.querySelectorAll('[role=status]')].map(n => n.textContent).join(' | ');
it('F0: 404 da coleção de documentos mostra indisponibilidade sem lista vazia, sem criar e com busca desativada', async () => {
 mocks.api.mockReset(); mocks.api.mockRejectedValueOnce(notFound());
 const { el } = await mount();
 expect(mocks.api).toHaveBeenCalledWith('synthetic', 'documentos', undefined, expect.any(AbortSignal));
 expect(statusText(el)).toContain(UNAVAILABLE);
 expect(el.querySelector('[role=alert]')).toBeNull();
 expect(el.textContent).not.toContain('Not Found');
 expect(el.textContent).not.toContain('Carregando documentos');
 expect(el.textContent).not.toContain('Nenhum documento disponível');
 expect(el.textContent).not.toContain('Documentos disponíveis');
 expect(el.textContent).not.toContain('Criar rascunho');
 expect(el.querySelector('h2')?.textContent).toBe('Conhecimento oficial');
 const search = el.querySelector('#conhecimento-busca') as HTMLInputElement;
 const submit = [...el.querySelectorAll('button')].find(b => b.textContent === 'Buscar') as HTMLButtonElement;
 expect(search).not.toBeNull(); expect(search.disabled).toBe(true); expect(submit.disabled).toBe(true);
 const hint = document.getElementById(search.getAttribute('aria-describedby') ?? '');
 expect(hint?.textContent).toContain('A busca fica disponível quando os documentos oficiais estiverem disponíveis');
 const refresh = [...el.querySelectorAll('button')].find(b => b.textContent === 'Atualizar') as HTMLButtonElement;
 expect(refresh.disabled).toBe(false);
 expect(el.querySelector('.conhecimento-screen')?.getAttribute('aria-busy')).toBe('false');
 expect(mocks.api).toHaveBeenCalledTimes(1);
});
it('F0: Atualizar depois da indisponibilidade recebe o contrato futuro 200 e reativa busca e ações', async () => {
 mocks.api.mockReset(); mocks.api.mockRejectedValueOnce(notFound());
 const { el, click } = await mount();
 expect(statusText(el)).toContain(UNAVAILABLE);
 mocks.api.mockResolvedValueOnce(panel(true));
 await click('Atualizar');
 expect(statusText(el)).not.toContain(UNAVAILABLE);
 expect(el.textContent).toContain('Orientação sintética');
 expect(el.textContent).toContain('Criar rascunho');
 expect((el.querySelector('#conhecimento-busca') as HTMLInputElement).disabled).toBe(false);
 expect(el.querySelector('#conhecimento-busca')?.hasAttribute('aria-describedby')).toBe(false);
});
it('F0: documentos 200 e busca 404 mostram busca indisponível, nunca ausência de trecho', async () => {
 const { el, input } = await mount();
 mocks.api.mockRejectedValueOnce(notFound());
 await input('#conhecimento-busca', 'acolhimento');
 await act(async () => el.querySelector('form')!.requestSubmit());
 expect(mocks.api).toHaveBeenLastCalledWith('synthetic', 'busca?q=acolhimento', undefined, expect.any(AbortSignal));
 expect(statusText(el)).toContain(SEARCH_UNAVAILABLE);
 expect(el.textContent).not.toContain('Nenhum trecho autorizado');
 expect(el.querySelector('[role=alert]')).toBeNull();
 expect(el.textContent).not.toContain('Not Found');
 expect(el.textContent).toContain('Orientação sintética');
 mocks.api.mockResolvedValueOnce([{ titulo: 'Resultado sintético', versao_id: 'r', trecho: 'Trecho autorizado', secao: '', ordem: 1 }]);
 await act(async () => el.querySelector('form')!.requestSubmit());
 expect(statusText(el)).not.toContain(SEARCH_UNAVAILABLE);
 expect(el.textContent).toContain('Trecho autorizado');
});
it('F0: retornos 200 vazios verdadeiros continuam distintos da indisponibilidade', async () => {
 mocks.api.mockResolvedValue({ pode_criar: false, responsavel_id: null, documentos: [] });
 const { el, input } = await mount();
 expect(el.textContent).toContain('Nenhum documento disponível para seu acesso.');
 expect(statusText(el)).not.toContain(UNAVAILABLE);
 mocks.api.mockResolvedValueOnce([]);
 await input('#conhecimento-busca', 'nada');
 await act(async () => el.querySelector('form')!.requestSubmit());
 expect(el.textContent).toContain('Nenhum trecho autorizado encontrado.');
 expect(statusText(el)).not.toContain(SEARCH_UNAVAILABLE);
});
it.each([
 ['403', () => new ApiError(403, 'Acesso indisponível')],
 ['500', () => new ApiError(500, 'Falha sintética')],
 ['rede', () => new TypeError('offline')],
])('F0: erro real %s na coleção de documentos continua alerta, não indisponibilidade', async (_name, error) => {
 mocks.api.mockReset(); mocks.api.mockRejectedValueOnce(error());
 const { el } = await mount();
 expect(el.querySelector('[role=alert]')).not.toBeNull();
 expect(statusText(el)).not.toContain(UNAVAILABLE);
 expect((el.querySelector('#conhecimento-busca') as HTMLInputElement).disabled).toBe(false);
});
it('F0: 401 na coleção de documentos expira a sessão', async () => {
 const { SessionExpiredError } = await import('@/lib/api');
 mocks.api.mockReset(); mocks.api.mockRejectedValueOnce(new SessionExpiredError());
 const onExpired = vi.fn();
 const el = document.createElement('div'); document.body.append(el); const root = createRoot(el);
 dispose = () => { act(() => root.unmount()); el.remove(); };
 await act(async () => root.render(<PainelConhecimento token="synthetic" onExpired={onExpired} />));
 expect(onExpired).toHaveBeenCalledTimes(1);
 expect(statusText(el)).not.toContain(UNAVAILABLE);
});
it('F0: erros reais da busca (500) continuam alerta', async () => {
 const { el, input } = await mount();
 mocks.api.mockRejectedValueOnce(new ApiError(500, 'Falha sintética da busca'));
 await input('#conhecimento-busca', 'acolhimento');
 await act(async () => el.querySelector('form')!.requestSubmit());
 expect(el.querySelector('[role=alert]')?.textContent).toContain('Falha sintética da busca');
 expect(statusText(el)).not.toContain(SEARCH_UNAVAILABLE);
});
it('F0: 404 na paginação, no detalhe e em ação continua erro específico', async () => {
 mocks.api.mockResolvedValue({ ...panel(), pagina: 1, tem_mais: true });
 const { el, click } = await mount();
 mocks.api.mockRejectedValueOnce(new ApiError(404, 'Página não encontrada'));
 await click('Carregar mais documentos e versões');
 expect(el.querySelector('[role=alert]')?.textContent).toContain('Página não encontrada');
 expect(statusText(el)).not.toContain(UNAVAILABLE);
 expect(el.textContent).toContain('Orientação sintética');
 mocks.api.mockRejectedValueOnce(new ApiError(404, 'Versão não encontrada'));
 await click('Ler versão 2');
 expect(el.querySelector('[role=alert]')?.textContent).toContain('Versão não encontrada');
 expect(statusText(el)).not.toContain(UNAVAILABLE);
});
it('F0: 404 de ação editorial continua alerta e recarrega o painel', async () => {
 const editable = panel(true); editable.documentos = [{ ...doc, versoes: [{ ...doc.versoes[0]!, acoes: ['revogar'] }] }];
 mocks.api.mockResolvedValue(editable); const { el, click } = await mount(); await click('Revogar versão');
 mocks.api.mockRejectedValueOnce(new ApiError(404, 'Documento não encontrado')).mockResolvedValueOnce(editable);
 await click('Confirmar revogar versão');
 expect(el.querySelector('[role=alert]')?.textContent).toContain('Documento não encontrado');
 expect(statusText(el)).not.toContain(UNAVAILABLE);
 expect(el.textContent).toContain('Orientação sintética');
});
it('F0: resposta antiga da coleção não sobrescreve desmontagem', async () => {
 mocks.api.mockReset();
 let reject: (e: unknown) => void = () => {};
 mocks.api.mockReturnValueOnce(new Promise((_r, j) => { reject = j; }));
 const { el } = await mount();
 dispose();
 dispose = () => {};
 await act(async () => reject(notFound()));
 expect(el.isConnected).toBe(false);
 expect(statusText(el)).not.toContain(UNAVAILABLE);
});
