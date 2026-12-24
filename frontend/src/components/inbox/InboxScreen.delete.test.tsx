// @vitest-environment jsdom
/** Excluir conversa (admin): o que a tela diz precisa bater com o que o servidor fez. */
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const auth = vi.hoisted(() => ({ token: 'synthetic', status: 'authenticated', user: { roles: ['admin'], appUserId: 'admin', churchId: 'church' }, expireSession: vi.fn() }));
const api = vi.hoisted(() => ({ fetchConversations: vi.fn(), fetchInboxAgentStatus: vi.fn(), fetchMessageWindow: vi.fn(), fetchMessageMediaUrls: vi.fn(), fetchConversationPhoto: vi.fn() }));
const request = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth-context', () => ({ useAuth: () => auth }));
vi.mock('@/lib/conversations-api', async original => ({ ...await original<typeof import('@/lib/conversations-api')>(), ...api }));
vi.mock('@/lib/dashboard-api', async original => ({ ...await original<typeof import('@/lib/dashboard-api')>(), authedFetch: request }));
import { InboxScreen } from './InboxScreen';
let root: Root, el: HTMLDivElement;
const conversation = { id: 'conv', nome: 'Contato sintético', telefone: '5500000000000', pessoaId: null, estado: 'ia', ultimaMensagem: 'Prévia sintética', naoLidas: 0, assumidoPor: null, assumidoPorNome: null, assumidoEm: null, esperaDesde: null, atualizadoEm: null, tipo: null, semInteresse: false };
let onDelete: () => Promise<Response>;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; vi.clearAllMocks();
  api.fetchConversations.mockResolvedValue({ items: [conversation, { ...conversation, id: 'other', nome: 'Outro contato' }], total: 2, page: 1, pageSize: 100 });
  api.fetchInboxAgentStatus.mockResolvedValue({ configured: true, ativo: true, pausedByChurch: false });
  api.fetchMessageWindow.mockResolvedValue({ items: [], cursorSupported: false });
  api.fetchMessageMediaUrls.mockResolvedValue({}); api.fetchConversationPhoto.mockResolvedValue(null);
  request.mockImplementation((_token: string, _path: string, init?: RequestInit) => init?.method === 'DELETE' ? onDelete() : Promise.resolve(Response.json({ status: 'disconnected' })));
  vi.stubGlobal('matchMedia', (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
  el = document.createElement('div'); document.body.append(el); root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); vi.unstubAllGlobals(); });

async function excluir() {
  await act(async () => root.render(h(InboxScreen)));
  await act(async () => el.querySelector<HTMLButtonElement>('button.conv')!.click());
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Excluir conversa"]')!.click());
  const confirmar = [...el.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent?.includes('Excluir conversa'))!;
  await act(async () => confirmar.click());
}

it('servidor apagou sem recibo (204): fecha a janela, tira da lista e confirma', async () => {
  onDelete = async () => new Response(null, { status: 204 });
  await excluir();
  expect(el.querySelector('[role="dialog"]')).toBeNull();
  expect([...el.querySelectorAll('button.conv')].map(b => b.textContent).join()).not.toContain('Contato sintético');
  expect(el.querySelectorAll('button.conv')).toHaveLength(1);
  expect(el.querySelector('.ds-toast--ok')?.textContent).toContain('Conversa excluída.');
  expect(el.textContent).not.toContain('Não foi possível excluir a conversa.');
  // A contagem acompanha: não sobra "1 de 2 conversas carregadas".
  expect(el.textContent).not.toContain('conversas carregadas');
});

it('servidor que devolve recibo continua mostrando o recibo na janela', async () => {
  onDelete = async () => Response.json({ id: 'recibo-sintetico', estado: 'pendente', camadas: {} });
  await excluir();
  expect(el.querySelector('[role="dialog"]')?.textContent).toContain('Recibo: recibo-sintetico');
  expect(el.querySelectorAll('button.conv')).toHaveLength(1);
});

it('recusa do servidor mantém a conversa na lista e o erro na janela', async () => {
  onDelete = async () => Response.json({ detail: 'Você não tem permissão para acessar este recurso' }, { status: 403 });
  await excluir();
  expect(el.querySelector('[role="dialog"]')?.textContent).toContain('Você não tem permissão');
  expect(el.querySelectorAll('button.conv')).toHaveLength(2);
});
