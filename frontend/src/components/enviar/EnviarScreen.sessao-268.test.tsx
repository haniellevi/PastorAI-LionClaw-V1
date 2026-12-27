// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { EnviarScreen } from './EnviarScreen';

const mocks=vi.hoisted(()=>({token:'sessao-a',roles:['pastor'] as string[],escondidas:new Set<string>(),lookup:vi.fn(),people:vi.fn(),history:vi.fn(),read:vi.fn(),save:vi.fn(),multiplicacoes:vi.fn(),expire:vi.fn()}));
vi.mock('@/lib/auth-context',()=>({useAuth:()=>({token:mocks.token,user:{roles:mocks.roles},expireSession:mocks.expire})}));
vi.mock('@/lib/multiplicacoes-api',()=>({getMultiplicacoesList:mocks.multiplicacoes}));
vi.mock('@/lib/lookup-api',()=>({fetchContactLookupPage:mocks.lookup,fetchCellLookupPage:vi.fn()}));
vi.mock('@/lib/enviar-api',()=>({getEnviarPessoas:mocks.people,getEnviarHistorico:mocks.history,getAvaliacao:mocks.read,postAvaliacao:mocks.save}));
// Formulários CAP-33 e Meus pedidos ficam fora do recorte; isolados para que todo lookup observado venha da Aptidão.
vi.mock('./PedidosLideranca',async()=>{
 const {useEffect}=await import('react');
 return {PedidosLideranca:({abertura,nomeacao,onDisponivel}:{
  abertura:boolean; nomeacao:boolean; onDisponivel:(valor:boolean)=>void;
 })=>{
  useEffect(()=>onDisponivel(abertura || nomeacao),[abertura,nomeacao,onDisponivel]);
  return <>{abertura && <p>Formulário de abertura isolado</p>}{nomeacao && <p>Formulário de nomeação isolado</p>}</>;
 }};
});
vi.mock('../minha-celula/MyRequestsList',()=>({MyRequestsList:()=><p>Meus pedidos isolados</p>}));
vi.mock('@/lib/hidden-features',()=>({isHidden:(parte:string)=>mocks.escondidas.has(parte)}));
globalThis.IS_REACT_ACT_ENVIRONMENT=true;

const unavailable={available:false as const};
const page=<T,>(items:T[])=>({available:true as const,items,total:items.length,page:1,page_size:25});
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>{resolve=r});return {promise,resolve};}
it('na troca de sessão, a capacidade antiga não autoriza buscar pessoas', async () => {
 const el = document.createElement('div');
 document.body.append(el);
 const root = createRoot(el);
 const pending = deferred<typeof unavailable>();
 mocks.multiplicacoes.mockResolvedValue({pendentes:[],registradas:[]});
 mocks.lookup.mockResolvedValue({items:[],total:0,page:1,pageSize:25});
 mocks.people.mockResolvedValueOnce(page([])).mockReturnValueOnce(pending.promise);
 try {
  await act(async () => root.render(<EnviarScreen/>));
  expect(mocks.lookup).toHaveBeenCalled();
  mocks.lookup.mockClear();
  mocks.token = 'sessao-b';
  await act(async () => root.render(<EnviarScreen/>));
  expect(mocks.lookup).not.toHaveBeenCalled();
  expect(el.textContent).toContain('Verificando disponibilidade');
  await act(async () => pending.resolve(unavailable));
  expect(el.textContent).toContain('indisponível nesta versão');
 } finally {
  act(() => root.unmount());
  el.remove();
 }
});
