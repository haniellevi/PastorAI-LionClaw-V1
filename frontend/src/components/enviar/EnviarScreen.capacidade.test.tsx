// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { detalheV1Sintetico } from '@/lib/enviar-detalhe.test-fixtures';
import { ApiError } from '@/lib/dashboard-api';
import { EnviarScreen } from './EnviarScreen';

const mocks=vi.hoisted(()=>({roles:['pastor'] as string[],servidorAberto:true,escondidas:new Set<string>(),lookup:vi.fn(),people:vi.fn(),history:vi.fn(),read:vi.fn(),save:vi.fn(),multiplicacoes:vi.fn(),expire:vi.fn()}));
vi.mock('@/lib/auth-context',()=>({useAuth:()=>({token:'fake',user:{roles:mocks.roles},expireSession:mocks.expire})}));
vi.mock('@/lib/multiplicacoes-api',()=>({getMultiplicacoesList:mocks.multiplicacoes}));
vi.mock('@/lib/lookup-api',()=>({fetchContactLookupPage:mocks.lookup,fetchCellLookupPage:vi.fn()}));
vi.mock('@/lib/enviar-api',()=>({getEnviarPessoas:mocks.people,getEnviarHistorico:mocks.history,getAvaliacao:mocks.read,postAvaliacao:mocks.save}));
// Formulários CAP-33 e Meus pedidos ficam fora do recorte; isolados para que todo lookup observado venha da Aptidão.
vi.mock('./PedidosLideranca',async()=>{
 const {useEffect}=await import('react');
 // Como o componente real: sem o "sim" do servidor não desenha nada e avisa que está indisponível.
 return {PedidosLideranca:({abertura,nomeacao,onDisponivel,revisaoCapacidade}:{
  abertura?:boolean; nomeacao?:boolean; onDisponivel:(valor:boolean)=>void; revisaoCapacidade?:number;
 })=>{
  const disponivel=mocks.servidorAberto && Boolean(abertura || nomeacao);
  useEffect(()=>onDisponivel(disponivel),[disponivel,onDisponivel,revisaoCapacidade]);
  if(!disponivel) return null;
  return <>{abertura && <p>Formulário de abertura isolado</p>}{nomeacao && <p>Formulário de nomeação isolado</p>}</>;
 }};
});
vi.mock('../minha-celula/MyRequestsList',()=>({MyRequestsList:()=><p>Meus pedidos isolados</p>}));
vi.mock('@/lib/hidden-features',()=>({isHidden:(parte:string)=>mocks.escondidas.has(parte)}));
globalThis.IS_REACT_ACT_ENVIRONMENT=true;

const unavailable={available:false as const};
const page=<T,>(items:T[])=>({available:true as const,items,total:items.length,page:1,page_size:25});
// CAP58c E2: detalhe v1 FUTURO e sintético com escrita habilitada (o formato antigo não mostra formulário).
const evaluation=detalheV1Sintetico({escrita:{estado:'habilitada',motivo:null,opcoes:['nao_apto']}});
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>{resolve=r});return {promise,resolve};}
let cleanup=()=>{};
beforeEach(()=>{
 mocks.roles=['pastor'];
 mocks.servidorAberto=true;
 mocks.escondidas.clear();
 mocks.multiplicacoes.mockResolvedValue({pendentes:[],registradas:[]});
 mocks.lookup.mockResolvedValue({items:[{id:'synthetic',nome:'Pessoa sintética'}],page:1,pageSize:25,total:1});
 mocks.history.mockResolvedValue(page([]));
 mocks.read.mockResolvedValue(evaluation);
});
afterEach(()=>{cleanup();vi.resetAllMocks()});
async function render(){
 const el=document.createElement('div');document.body.append(el);const root=createRoot(el);
 cleanup=()=>{act(()=>root.unmount());el.remove()};
 await act(async()=>root.render(<EnviarScreen/>));
 return el;
}
const aptidao=(el:HTMLElement)=>el.querySelector<HTMLElement>('section[aria-label="Avaliar aptidão"]');
const button=(el:HTMLElement,label:string)=>[...el.querySelectorAll('button')].find(b=>b.textContent===label);
const refresh=(el:HTMLElement)=>act(async()=>button(el,' Atualizar')!.click());
function expectNoAction(el:HTMLElement){
 expect(mocks.lookup).not.toHaveBeenCalled();
 expect(mocks.read).not.toHaveBeenCalled();
 expect(mocks.save).not.toHaveBeenCalled();
 expect(el.querySelector('#enviar-pessoa')).toBeNull();
 expect(el.querySelector('section[aria-label="Avaliação de aptidão à liderança"]')).toBeNull();
 for(const text of ['Aptidão registrada','Registrar decisão','Nenhuma avaliação registrada'])expect(el.textContent).not.toContain(text);
}

it('verificando: resposta de pessoas retida não monta lookup; 404 depois mostra indisponível sem lookup, detalhe ou POST',async()=>{
 const pending=deferred<typeof unavailable>();
 mocks.people.mockReturnValue(pending.promise);
 const el=await render();
 const section=aptidao(el)!;
 expect(section).not.toBeNull();
 expect(section.textContent).toContain('Aptidão à liderança');
 expect(section.querySelector('[role="status"]')?.textContent).toContain('Verificando disponibilidade da avaliação…');
 expect(section.querySelector('button')).toBeNull();
 expectNoAction(el);
 await act(async()=>pending.resolve(unavailable));
 expect(section.querySelector('[role="status"]')?.textContent).toBe('A lista de pessoas para avaliar ainda não aparece aqui. A avaliação fica no cadastro da pessoa: em Admin, toque em Pessoas, depois no nome, e procure Avaliação de aptidão à liderança. Só o administrador abre essa tela.');
 expect(section.textContent).not.toContain('Selecione uma pessoa');
 expectNoAction(el);
 // Funções legadas preservadas.
 expect(mocks.multiplicacoes).toHaveBeenCalled();
 expect(el.textContent).toContain('Nenhuma multiplicação aguardando decisão.');
 expect(el.textContent).toContain('Meus pedidos isolados');
 expect(el.textContent).toContain('Formulário de abertura isolado');
});

it('erro real ao verificar não deduz indisponibilidade nem monta lookup',async()=>{
 mocks.people.mockRejectedValue(new ApiError(500,'Falha interna sintética'));
 const el=await render();
 const section=aptidao(el)!;
 expect(section.textContent).toContain('Não foi possível verificar a disponibilidade da avaliação agora. Use Atualizar.');
 expect(section.textContent).not.toContain('ainda não aparece aqui');
 expect(el.querySelector('[role="alert"]')?.textContent).toContain('Falha interna sintética');
 expectNoAction(el);
});

it('capacidade confirmada (200) monta lookup e painel como hoje',async()=>{
 mocks.people.mockResolvedValue(page([]));
 const el=await render();
 expect(mocks.lookup).toHaveBeenCalledTimes(1);
 await act(async()=>button(el,'Pessoa sintética')!.click());
 expect(mocks.read).toHaveBeenCalledWith('fake','synthetic');
 expect(el.textContent).toContain('Decisão da coordenação');
});

it('200 → 404 via Atualizar desmonta o painel, limpa a pessoa e não envia; 404 → 200 volta sem seleção antiga',async()=>{
 mocks.people.mockResolvedValueOnce(page([])).mockResolvedValueOnce(unavailable).mockResolvedValue(page([]));
 const el=await render();
 await act(async()=>button(el,'Pessoa sintética')!.click());
 expect(el.textContent).toContain('Decisão da coordenação');
 await refresh(el);
 expect(aptidao(el)!.textContent).toContain('A lista de pessoas para avaliar ainda não aparece aqui.');
 expect(el.querySelector('#enviar-pessoa')).toBeNull();
 expect(el.textContent).not.toContain('Decisão da coordenação');
 expect(mocks.save).not.toHaveBeenCalled();
 await refresh(el);
 expect(el.querySelector('#enviar-pessoa')).not.toBeNull();
 expect(el.querySelector('section[aria-label="Avaliação de aptidão à liderança"]')).toBeNull();
 expect(mocks.read).toHaveBeenCalledTimes(1);
 expect(mocks.save).not.toHaveBeenCalled();
});

it('erro transitório depois de capacidade confirmada não desmonta o painel nem descarta o motivo digitado',async()=>{
 mocks.people.mockResolvedValueOnce(page([])).mockRejectedValueOnce(new ApiError(500,'Falha interna sintética'));
 const el=await render();
 await act(async()=>button(el,'Pessoa sintética')!.click());
 const reason=el.querySelector('textarea')!;
 act(()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(reason,'Motivo sintético em edição');reason.dispatchEvent(new Event('input',{bubbles:true}))});
 await refresh(el);
 expect(el.querySelector('[role="alert"]')?.textContent).toContain('Falha interna sintética');
 expect(el.querySelector('textarea')?.value).toBe('Motivo sintético em edição');
 expect(mocks.save).not.toHaveBeenCalled();
});

it('trocar de aba não reinicia a verificação nem desmonta o painel',async()=>{
 mocks.people.mockResolvedValue(page([]));
 mocks.history.mockResolvedValue(unavailable);
 const el=await render();
 await act(async()=>button(el,'Pessoa sintética')!.click());
 await act(async()=>button(el,'Histórico')!.click());
 expect(el.textContent).toContain('Histórico do Enviar indisponível nesta versão do servidor.');
 expect(el.textContent).toContain('Decisão da coordenação');
 expect(aptidao(el)!.textContent).not.toContain('ainda não aparece aqui');
});

it('líder de célula não vê a seção de Aptidão e não dispara lookup',async()=>{
 mocks.roles=['lider_celula'];
 mocks.people.mockResolvedValue(unavailable);
 const el=await render();
 expect(aptidao(el)).toBeNull();
 expect(mocks.people).not.toHaveBeenCalled();
 expect(el.textContent).toContain('Meus pedidos isolados');
 expectNoAction(el);
});

const casosSemPanorama=['admin','pastor','lider_celula'].flatMap(papel=>[false,true].map(aberto=>({papel,aberto,servidor:aberto?'aberto':'fechado'})));
it.each(casosSemPanorama)('panoramaEnviar escondido ($papel, servidor $servidor): não pede /enviar, não trava em Verificando e mantém atalhos e Meus pedidos',async({papel,aberto})=>{
 mocks.roles=[papel];
 mocks.servidorAberto=aberto;
 mocks.escondidas.add('panoramaEnviar').add('pedidoAbrirCelula').add('pedidoNomearLider');
 const el=await render();
 expect(el.querySelector('section[aria-label="Pessoas e histórico de Enviar"]')).toBeNull();
 expect(el.textContent).not.toContain('Pessoas e histórico');
 expect(el.textContent).not.toContain('Aqui você acompanha o panorama.');
 expect(el.textContent).not.toContain('indisponível nesta versão do servidor');
 expect(el.textContent).not.toContain('Verificando');
 expect(mocks.people).not.toHaveBeenCalled();
 expect(mocks.history).not.toHaveBeenCalled();
 expectNoAction(el);
 const nav=el.querySelector('nav[aria-label="Ações de Enviar"]');
 expect(nav).not.toBeNull();
 const links=()=>[...el.querySelectorAll('nav[aria-label="Ações de Enviar"] a')].map(a=>a.textContent);
 const esperados=[...(aberto?['Iniciar nomeação ou abertura']:[]),'Solicitar multiplicação em Minha Célula',
  ...(papel==='lider_celula'?[]:['Decidir na Central de Célula'])];
 const conferePedidos=()=>{
  expect(links()).toEqual(esperados);
  expect(el.querySelector('#enviar-pedidos')?.getAttribute('aria-label')).toBe(aberto?'Nomeações':'Meus pedidos');
  for(const form of ['Formulário de abertura isolado','Formulário de nomeação isolado'])expect(el.textContent?.includes(form)).toBe(aberto);
 };
 conferePedidos();
 expect(el.textContent).toContain('Meus pedidos isolados');
 if(papel==='lider_celula'){
  expect(aptidao(el)).toBeNull();
 }else{
  const section=aptidao(el)!;
  expect(section).not.toBeNull();
  if(papel==='admin'){
   expect(section.textContent).toContain('A avaliação de aptidão já funciona no cadastro da pessoa, em Admin, Pessoas.');
  }else{
   expect(section.textContent).toContain('Procure a administração da igreja para a avaliação de aptidão.');
   expect(section.textContent).not.toContain('Pessoas');
  }
  expect(section.textContent).not.toContain('Verificando');
 }
 await refresh(el);
 conferePedidos();
 expect(mocks.people).not.toHaveBeenCalled();
 expect(mocks.history).not.toHaveBeenCalled();
});
