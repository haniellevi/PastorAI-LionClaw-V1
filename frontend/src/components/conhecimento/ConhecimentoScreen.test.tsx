// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PainelConhecimento } from './ConhecimentoScreen';
import { SessionExpiredError } from '@/lib/api';
import { ApiError } from '@/lib/dashboard-api';
import type { Documento, Painel } from '@/lib/conhecimento-api';
const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock('@/lib/conhecimento-api', async original => ({ ...await original<typeof import('@/lib/conhecimento-api')>(), conhecimento: mocks.api }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let dispose = () => {};
const doc = { id: 'internal-document', titulo: 'Orientação sintética', assunto: 'Institucional', vigente_id: 'internal-version', versoes: [{ id: 'internal-version', numero: 2, estado: 'publicada', publicos: ['institucional_publico'], criada_em: '2026-10-19T12:00:00Z', publicada_em: null, revisada_em: null, vigente: true, pode_ler: true, acoes: [] as string[] }] };
const panel = (edit = false): Painel => ({ pode_criar: edit, responsavel_id: edit ? 'internal-user' : null, documentos: [doc] });
beforeEach(() => { mocks.api.mockResolvedValue(panel()); });
afterEach(() => { dispose(); vi.resetAllMocks(); });
async function mount() {
 const el = document.createElement('div'); document.body.append(el); const root = createRoot(el); const onExpired = vi.fn();
 dispose = () => { act(() => root.unmount()); el.remove(); };
 await act(async () => root.render(<PainelConhecimento token="synthetic" onExpired={onExpired} />));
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
 return { el, click, input, onExpired };
}
it('leitor usa ações do servidor, texto seguro e nenhum ID visível', async () => {
 const { el, click } = await mount();
 expect(el.textContent).toContain('Versão vigente: versão 2');
 expect(el.textContent).toContain('Para publicar, é preciso enviar para revisão. Registrar a revisão é opcional. Só o administrador publica.');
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
 const formulario = el.querySelector('.conhecimento-detail form')!.textContent;
 expect(formulario).toContain('O documento só aparece para o público escolhido depois que o administrador publicar.');
 expect(formulario).toContain('Membros, discípulos, líderes e pastores');
 await input('#conhecimento-titulo', 'Título fictício'); await input('#conhecimento-assunto', 'Assunto');
 await input('#conhecimento-origem', 'Documento aprovado'); await input('#conhecimento-texto', 'Conteúdo fictício');
 mocks.api.mockResolvedValueOnce({ documento_id: 'new-doc', versao_id: 'new-version' }).mockResolvedValueOnce(panel(true));
 await act(async () => el.querySelector<HTMLFormElement>('.conhecimento-detail form')!.requestSubmit());
 const created = mocks.api.mock.calls.find(call => call[1] === 'documentos' && call[2]);
 expect(created?.[2]).toMatchObject({ titulo: 'Título fictício', conteudo: 'Conteúdo fictício', responsavel_id: 'internal-user', publicos: [] });
 expect(mocks.api.mock.calls.some(call => String(call[1]).startsWith('versoes/'))).toBe(false);
 const restrito = 'só aparece para quem escreveu e para o administrador, até ser enviado para revisão.';
 expect(statusText(el)).toContain(`Rascunho salvo. Ele ${restrito}`);
 expect(cartaoPendente(el)).toContain(`O rascunho ${restrito} Se você sair da tela, o envio fica em “Versões e histórico”.`);
 mocks.api.mockResolvedValueOnce({}).mockResolvedValueOnce(panel(true)); await click('Enviar rascunho salvo para revisão');
 expect(mocks.api.mock.calls.some(call => call[1] === 'documentos/new-doc/enviar-revisao' && call[2].versao_id === 'new-version')).toBe(true);
});
it('confirma substituição com público e vigência e repete payload idempotente', async () => {
 const editable = panel(true); editable.documentos = [{ ...doc, versoes: [{ ...doc.versoes[0]!, estado: 'em_revisao', vigente: false, acoes: ['enviar-revisao', 'publicar'] }] }];
 mocks.api.mockResolvedValue(editable); const { el, click } = await mount();
 await click('Enviar para revisão'); expect(el.textContent).toContain('O administrador e o pastor responsável por Conhecimento oficial poderão ler esta versão. O envio não publica o documento.');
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
 expect(el.textContent).toContain('O texto deixa de aparecer para todos, menos para o administrador e para quem escreveu. O administrador pode criar uma nova versão do documento.');
 mocks.api.mockRejectedValueOnce(new ApiError(403, 'Sem permissão editorial')).mockResolvedValueOnce({ pode_criar: false, responsavel_id: null, documentos: [] });
 await click('Confirmar revogar versão'); expect(el.textContent).not.toContain('Criar rascunho'); expect(el.textContent).not.toContain('Orientação sintética');
 expect(el.querySelector('[role=alert]')?.textContent).toContain('Sem permissão editorial');
});

it('substitui publicação restrita com texto novo sem consultar conteúdo não autorizado', async () => {
 const editable = panel(true);
 editable.documentos = [{ ...doc, versoes: [{ ...doc.versoes[0]!, pode_ler: false, acoes: ['editar', 'revogar'] }] }];
 mocks.api.mockResolvedValue(editable);
 const { el, click } = await mount();
 expect(el.querySelector('article')?.textContent).toContain('Você não está no público desta versão, por isso não pode ler o texto.');
 await click('Criar nova versão');
 expect(el.textContent).toContain('Você não tem acesso ao texto anterior. Escreva a nova versão do zero.');
 expect(el.textContent).toContain('Alterar texto ou público cria uma nova versão que exige aprovação.');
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
 mocks.api.mockResolvedValueOnce({ ...panel(), documentos: [{ ...doc, versoes: [{ ...doc.versoes[0]!, id: 'older-version', numero: 1, estado: 'substituida', vigente: false, pode_ler: false }, { ...doc.versoes[0]!, id: 'withdrawn-version', numero: 3, estado: 'revogada', vigente: false, pode_ler: false }] }], pagina: 2, tem_mais: false });
 await click('Carregar mais documentos e versões');
 expect(el.querySelectorAll('article')).toHaveLength(1);
 expect(el.textContent).toContain('Versão 1'); expect(el.textContent).toContain('Versão 2');
 const [substituida, vigente, retirada] = [...el.querySelectorAll('article li')].map(n => n.textContent);
 expect(substituida).toContain('Texto substituído por uma versão mais nova. Só o administrador e quem escreveu podem abrir.');
 expect(retirada).toContain('Texto retirado. Só o administrador e quem escreveu podem abrir.');
 expect(vigente).not.toContain('podem abrir');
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

// Falha ao salvar: nada do que a pessoa digitou pode sumir, e o motivo precisa ficar à vista.
const CAMPOS = ['titulo', 'assunto', 'origem', 'texto'];
const DIGITADO = ['Título digitado', 'Assunto digitado', 'Origem digitada', 'Texto longo digitado'];
const NAO_SALVO = 'O rascunho não foi salvo. Copie seu texto, no fim da página, antes de tocar em qualquer outro botão.';
const campo = (el: HTMLElement, nome: string) => el.querySelector(`#conhecimento-${nome}`) as HTMLInputElement | null;
const digitado = (el: HTMLElement) => CAMPOS.map(nome => campo(el, nome)?.value);
const alerta = (el: HTMLElement) => el.querySelector('[role=alert]');
const cartaoPendente = (el: HTMLElement) => [...el.querySelectorAll('section')].find(s => s.querySelector('h3')?.textContent?.startsWith('Rascunho pendente'))?.textContent;
const salvar = (el: HTMLElement) => act(async () => el.querySelector<HTMLFormElement>('.conhecimento-detail form')!.requestSubmit());
const enviados = () => mocks.api.mock.calls.filter(call => call[2]);
async function escrever({ el, click, input }: Awaited<ReturnType<typeof mount>>) {
 await click('Criar rascunho');
 for (const [i, nome] of CAMPOS.entries()) await input(`#conhecimento-${nome}`, DIGITADO[i]!);
 await act(async () => el.querySelector<HTMLInputElement>('.conhecimento-check input')!.click());
}
it.each([
 [409, 'A versão mudou; atualize o documento'],
 [403, 'Sem responsabilidade editorial vigente'],
 [404, 'Documento não encontrado'],
])('salvar recusado com %s mantém o que foi digitado e manda copiar antes de qualquer botão', async (status, motivo) => {
 mocks.api.mockResolvedValue(panel(true));
 const tela = await mount(); const { el } = tela; await escrever(tela);
 mocks.api.mockRejectedValueOnce(new ApiError(status, motivo));
 await salvar(el);
 expect(digitado(el)).toEqual(DIGITADO);
 expect(el.querySelector<HTMLInputElement>('.conhecimento-check input')!.checked).toBe(true);
 expect(el.querySelector('fieldset')!.disabled).toBe(false);
 expect(alerta(el)?.textContent).toBe(`${motivo}. ${NAO_SALVO}`);
});
it('nova versão recusada porque outra pessoa salvou antes continua com a correção digitada', async () => {
 const editavel = panel(true); editavel.documentos = [{ ...doc, versoes: [{ ...doc.versoes[0]!, acoes: ['editar'] }] }];
 mocks.api.mockResolvedValue(editavel); const { el, click, input } = await mount();
 mocks.api.mockResolvedValueOnce({ titulo: doc.titulo, conteudo: 'Texto atual', origem: 'Manual', estado: 'publicada', publicos: ['membros'] });
 await click('Criar nova versão'); await input('#conhecimento-texto', 'Correção longa digitada');
 mocks.api.mockRejectedValueOnce(new ApiError(409, 'A versão mudou; atualize o documento'));
 await salvar(el);
 expect(el.querySelector('.conhecimento-detail h3')?.textContent).toBe(`Nova versão de ${doc.titulo}`);
 expect(campo(el, 'texto')?.value).toBe('Correção longa digitada'); expect(campo(el, 'origem')?.value).toBe('Manual');
 expect(alerta(el)?.textContent).toContain(NAO_SALVO);
});
it('salvar recusado explica o motivo mesmo se a lista também falhar', async () => {
 mocks.api.mockResolvedValue(panel(true));
 const tela = await mount(); const { el } = tela; await escrever(tela);
 mocks.api.mockRejectedValueOnce(new ApiError(409, 'A versão mudou; atualize o documento')).mockRejectedValueOnce(new TypeError('offline'));
 await salvar(el);
 expect(digitado(el)).toEqual(DIGITADO);
 expect(alerta(el)?.textContent).toContain('A versão mudou'); expect(alerta(el)?.textContent).toContain(NAO_SALVO);
});
it('recusa dos dados pelo servidor também manda copiar, porque a mensagem dele manda atualizar', async () => {
 mocks.api.mockResolvedValue(panel(true));
 const tela = await mount(); const { el } = tela; await escrever(tela);
 mocks.api.mockRejectedValueOnce(new ApiError(422, 'Não foi possível concluir. Atualize e tente novamente.'));
 await salvar(el);
 expect(digitado(el)).toEqual(DIGITADO);
 expect(alerta(el)?.textContent).toBe(`Não foi possível concluir. Atualize e tente novamente. ${NAO_SALVO}`);
});
it('sem permissão para salvar, o botão fica desligado em vez de não responder', async () => {
 mocks.api.mockResolvedValue(panel(true));
 const tela = await mount(); const { el } = tela; await escrever(tela);
 const botao = () => el.querySelector<HTMLButtonElement>('.conhecimento-detail [type=submit]')!;
 expect(botao().disabled).toBe(false);
 mocks.api.mockRejectedValueOnce(new ApiError(403, 'Sem responsabilidade editorial vigente'));
 await salvar(el);
 expect(botao().disabled).toBe(true);
});
it('aviso e erro antigos somem assim que começa outra ação e nunca aparecem juntos', async () => {
 const editavel = panel(true); editavel.documentos = [{ ...doc, versoes: [{ ...doc.versoes[0]!, acoes: ['revogar'] }] }];
 mocks.api.mockResolvedValue(editavel); const { el, click, input } = await mount();
 const concluir = async () => { await click('Revogar versão'); await click('Confirmar revogar versão'); expect(statusText(el)).toContain('Operação concluída'); };
 await concluir();
 let recusar: (e: unknown) => void = () => {};
 mocks.api.mockReturnValueOnce(new Promise((_ok, erro) => { recusar = erro; }));
 await click('Ler versão 2');
 expect(el.textContent).not.toContain('Operação concluída');
 await act(async () => recusar(new ApiError(404, 'Versão não encontrada')));
 expect(alerta(el)?.textContent).toBe('Versão não encontrada'); expect(el.textContent).not.toContain('Operação concluída');
 // Campo barrado na própria tela também é outra ação; o motivo não passa para o formulário seguinte.
 const barrar = async () => {
  await click('Criar rascunho'); expect(el.textContent).not.toContain('só tem espaço');
  for (const nome of CAMPOS) await input(`#conhecimento-${nome}`, ' ');
  await salvar(el);
  expect([...el.querySelectorAll('[role=alert]')].map(n => n.textContent)).toEqual(['Este campo só tem espaço. Escreva algo para salvar.']);
 };
 await barrar();
 await concluir(); await barrar();
 expect(el.textContent).not.toContain('Operação concluída');
});
it.each([
 ['Salvar rascunho', 'O rascunho foi salvo, mas a lista não carregou. Toque em Atualizar.'],
 ['Revogar versão', 'A operação foi feita, mas a lista não carregou. Toque em Atualizar.'],
])('%s que deu certo com a lista fora do ar mostra uma mensagem só, sem dizer que falhou', async (acao, mensagem) => {
 const editavel = panel(true); editavel.documentos = [{ ...doc, versoes: [{ ...doc.versoes[0]!, acoes: ['revogar'] }] }];
 mocks.api.mockResolvedValue(editavel); const tela = await mount(); const { el, click } = tela;
 if (acao === 'Salvar rascunho') await escrever(tela); else await click(acao);
 mocks.api.mockResolvedValueOnce({ documento_id: 'new-doc', versao_id: 'new-version' }).mockRejectedValueOnce(new TypeError('offline'));
 if (acao === 'Salvar rascunho') await salvar(el); else await click('Confirmar revogar versão');
 expect(alerta(el)?.textContent).toBe(mensagem); expect(statusText(el)).toBe('');
 expect(el.textContent).not.toContain('não foi salvo');
});
it('o erro recebe o foco sempre que aparece, mesmo repetido, para ficar à vista', async () => {
 mocks.api.mockResolvedValue(panel(true));
 const tela = await mount(); const { el, click } = tela; await escrever(tela);
 mocks.api.mockRejectedValueOnce(new TypeError('offline'));
 await salvar(el);
 expect(alerta(el)?.textContent).toBe('Não foi possível conectar. Tente novamente.');
 expect(document.activeElement).toBe(alerta(el));
 expect(alerta(el)?.className).toBe('error-banner'); // Sem a faixa das outras telas, o erro parece parte do parágrafo de cima.
 const repetir = [...el.querySelectorAll('button')].find(b => b.textContent === 'Repetir operação')!;
 repetir.focus(); expect(document.activeElement).toBe(repetir);
 mocks.api.mockRejectedValueOnce(new TypeError('offline'));
 await click('Repetir operação');
 expect(document.activeElement).toBe(alerta(el));
});
// A sessão dura 8 horas e não se renova com o uso: quem escreve muito tempo só descobre ao salvar.
it.each(['rascunho novo', 'nova versão', 'Repetir operação'])('sessão vencida ao salvar (%s): o texto fica, o aviso aparece e só Atualizar leva ao login', async caminho => {
 const editavel = panel(true); editavel.documentos = [{ ...doc, versoes: [{ ...doc.versoes[0]!, acoes: ['editar'] }] }];
 mocks.api.mockResolvedValue(editavel); const tela = await mount(); const { el, click, input, onExpired } = tela;
 if (caminho === 'nova versão') {
  mocks.api.mockResolvedValueOnce({ titulo: doc.titulo, conteudo: 'Texto atual', origem: 'Manual', estado: 'publicada', publicos: ['membros'] });
  await click('Criar nova versão'); await input('#conhecimento-texto', 'Correção longa digitada');
 } else await escrever(tela);
 if (caminho === 'Repetir operação') { mocks.api.mockRejectedValueOnce(new TypeError('offline')); await salvar(el); }
 mocks.api.mockRejectedValueOnce(new SessionExpiredError());
 if (caminho === 'Repetir operação') await click(caminho); else await salvar(el);
 expect(onExpired).not.toHaveBeenCalled();
 expect(digitado(el)).toEqual(caminho === 'nova versão' ? [undefined, undefined, 'Manual', 'Correção longa digitada'] : DIGITADO);
 expect(el.querySelector('fieldset')!.disabled).toBe(false); // Campo desligado não deixa selecionar o texto no celular.
 expect(alerta(el)?.textContent).toBe('Sua sessão venceu e o rascunho não foi salvo. Copie seu texto, no fim da página, e só depois toque em Atualizar para entrar de novo.');
 mocks.api.mockRejectedValueOnce(new SessionExpiredError()); await click('Atualizar');
 expect(onExpired).toHaveBeenCalledTimes(1);
});
it.each(['Atualizar', 'Ler versão 2', 'Confirmar revogar versão', 'Repetir operação'])('sessão vencida sem formulário aberto (%s) continua indo direto ao login', async botao => {
 const editavel = panel(true); editavel.documentos = [{ ...doc, versoes: [{ ...doc.versoes[0]!, acoes: ['revogar'] }] }];
 mocks.api.mockResolvedValue(editavel); const { el, click, onExpired } = await mount();
 if (botao === 'Confirmar revogar versão' || botao === 'Repetir operação') await click('Revogar versão');
 if (botao === 'Repetir operação') { mocks.api.mockRejectedValueOnce(new TypeError('offline')); await click('Confirmar revogar versão'); }
 mocks.api.mockRejectedValueOnce(new SessionExpiredError()); await click(botao);
 expect(onExpired).toHaveBeenCalledTimes(1); expect(alerta(el)).toBeNull();
});
it('sem confirmação do servidor, só o cartão do rascunho avisa que o texto digitado existe apenas na tela', async () => {
 const repetir = 'O resultado ainda não foi confirmado. Repita a mesma operação com segurança para consultar o recibo.';
 const cartao = (el: HTMLElement) => [...el.querySelectorAll('section')].find(s => s.textContent?.includes('Repetir operação'))?.querySelector('p')?.textContent;
 const editavel = panel(true); editavel.documentos = [{ ...doc, versoes: [{ ...doc.versoes[0]!, estado: 'em_revisao', vigente: false, acoes: ['publicar'] }] }];
 mocks.api.mockResolvedValue(editavel); const tela = await mount(); const { el, click } = tela;
 await click('Aprovar e publicar'); mocks.api.mockRejectedValueOnce(new TypeError('offline')); await click('Confirmar aprovar e publicar');
 expect(cartao(el)).toBe(repetir);
 mocks.api.mockResolvedValueOnce({}); await click('Repetir operação');
 await escrever(tela); mocks.api.mockRejectedValueOnce(new TypeError('offline')); await salvar(el);
 expect(cartao(el)).toBe(`${repetir} Não saia desta tela nem recarregue a página: o que você digitou só está aqui.`);
});

// Listas como o servidor devolve em cada caso: o rascunho de outra pessoa não vem na lista do pastor.
const DE_OUTRO = 'A versão mais recente é de outra pessoa. Para mudar este documento, fale com o administrador.';
const noAr = doc.versoes[0]!;
const trocada = { ...noAr, estado: 'substituida', vigente: false };
const porCima = (estado: string, acoes: string[]) => ({ ...noAr, id: 'newer-version', numero: 3, estado, vigente: false, acoes });
const foraDoHistorico = (el: HTMLElement) => [...el.querySelectorAll('article > p')].map(p => p.textContent); // “Versões e histórico” começa fechado.
it.each<[string, Documento]>([
 ['rascunho do administrador sobre a versão no ar', doc],
 ['versão dele substituída por ajuste do administrador', { ...doc, vigente_id: null, versoes: [trocada] }],
 ['rascunho do pastor anterior depois da troca de responsável', { ...doc, versoes: [noAr, { ...trocada, id: 'newer-version', numero: 3, pode_ler: false }] }],
])('pastor sem “Criar nova versão” lê o motivo e com quem falar: %s', async (_caso, documento) => {
 mocks.api.mockResolvedValue({ ...panel(true), documentos: [documento] }); const { el } = await mount();
 expect(el.textContent).not.toContain('Criar nova versão'); expect(foraDoHistorico(el)).toContain(DE_OUTRO);
});
it.each<[string, Painel]>([
 ['administrador', { ...panel(true), documentos: [{ ...doc, versoes: [{ ...noAr, acoes: ['revogar'] }, porCima('rascunho', ['editar', 'enviar-revisao', 'revogar'])] }] }],
 ['quem só lê', { ...panel(), documentos: [{ ...doc, vigente_id: null, vigente_numero: 1, versoes: [{ ...noAr, numero: 1, publicos: [] }] }] }],
 ['pastor com versão em revisão', { ...panel(true), documentos: [{ ...doc, versoes: [noAr, porCima('em_revisao', ['editar', 'revisar'])] }] }],
 ['pastor com o próprio rascunho', { ...panel(true), documentos: [{ ...doc, versoes: [noAr, porCima('rascunho', ['editar', 'enviar-revisao'])] }] }],
 ['versão no ar só na próxima página', { ...panel(true), tem_mais: true, documentos: [{ ...doc, versoes: [porCima('revogada', [])] }] }],
])('a tela não diz que a versão é de outra pessoa: %s', async (_caso, lista) => {
 mocks.api.mockResolvedValue(lista); const { el } = await mount();
 expect(el.querySelector('article h4')?.textContent).toBe(doc.titulo); expect(el.textContent).not.toContain('de outra pessoa');
});
it.each(CAMPOS)('campo %s só com espaço é barrado antes de enviar, com o motivo junto dele e sem limpar nada', async nome => {
 mocks.api.mockResolvedValue(panel(true));
 const tela = await mount(); const { el, input } = tela; await escrever(tela);
 await input(`#conhecimento-${nome}`, '   ');
 const antes = digitado(el);
 el.querySelector<HTMLButtonElement>('.conhecimento-detail [type=submit]')!.focus();
 await salvar(el);
 expect(enviados()).toHaveLength(0); expect(digitado(el)).toEqual(antes);
 const barrado = campo(el, nome)!;
 expect(document.activeElement).toBe(barrado); expect(barrado.getAttribute('aria-invalid')).toBe('true');
 expect(document.getElementById(barrado.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Este campo só tem espaço. Escreva algo para salvar.');
 expect(el.querySelectorAll('[role=alert]')).toHaveLength(1);
 await input(`#conhecimento-${nome}`, 'Agora com texto');
 expect(alerta(el)).toBeNull(); expect(barrado.hasAttribute('aria-invalid')).toBe(false);
 mocks.api.mockResolvedValueOnce({ documento_id: 'new-doc', versao_id: 'new-version' });
 await salvar(el);
 expect(enviados()).toHaveLength(1);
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
