// @vitest-environment jsdom
/** Pedidos de abrir célula e de nomear líder: escondidos ou devolvidos, um de cada vez. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EnviarScreen } from './EnviarScreen';

const estado=vi.hoisted(()=>({roles:['pastor'] as string[],escondidas:new Set<string>(),expire:vi.fn()}));
vi.mock('@/lib/hidden-features',()=>({isHidden:(parte:string)=>estado.escondidas.has(parte)}));
vi.mock('@/lib/auth-context',()=>({useAuth:()=>({token:'fake',user:{roles:estado.roles},expireSession:estado.expire})}));
vi.mock('@/lib/multiplicacoes-api',()=>({getMultiplicacoesList:async()=>({pendentes:[],registradas:[]})}));
vi.mock('@/lib/enviar-api',()=>({getEnviarPessoas:async()=>({available:false}),getEnviarHistorico:async()=>({available:false})}));
vi.mock('./PedidosLideranca',async()=>{
 const {useEffect}=await import('react');
 return {PedidosLideranca:({abertura,nomeacao,onDisponivel}:{
  abertura:boolean; nomeacao:boolean; onDisponivel:(valor:boolean)=>void;
 })=>{
  useEffect(()=>onDisponivel(abertura || nomeacao),[abertura,nomeacao,onDisponivel]);
  return <>{abertura && <p>Formulário de abertura</p>}{nomeacao && <p>Formulário de nomeação</p>}</>;
 }};
});
vi.mock('../minha-celula/MyRequestsList',()=>({MyRequestsList:()=><p>Lista dos meus pedidos</p>}));
globalThis.IS_REACT_ACT_ENVIRONMENT=true;

let cleanup=()=>{};
beforeEach(()=>{estado.roles=['pastor'];estado.escondidas.clear()});
afterEach(()=>cleanup());
async function render(){
 const el=document.createElement('div');document.body.append(el);const root=createRoot(el);
 cleanup=()=>{act(()=>root.unmount());el.remove()};
 await act(async()=>root.render(<EnviarScreen/>));
 return el;
}

it.each(['admin','pastor','lider_celula'])('os dois escondidos (%s): fica só a lista do que já foi pedido, com nome próprio',async papel=>{
 estado.roles=[papel];
 estado.escondidas.add('pedidoAbrirCelula').add('pedidoNomearLider');
 const el=await render();
 const pedidos=el.querySelector('#enviar-pedidos')!;
 expect(pedidos.getAttribute('aria-label')).toBe('Meus pedidos');
 expect(pedidos.textContent).toBe('Lista dos meus pedidos');
 expect(el.textContent).not.toMatch(/Formulário de|Iniciar (nomeação|abertura)/);
 // Multiplicação continua à mostra.
 expect(el.querySelector('a[href="#minha-celula"]')?.textContent).toBe('Solicitar multiplicação em Minha Célula');
 expect(el.textContent).toContain('Nenhuma multiplicação aguardando decisão.');
});

it.each([
 ['pedidoAbrirCelula','Formulário de nomeação','Formulário de abertura'],
 ['pedidoNomearLider','Formulário de abertura','Formulário de nomeação'],
])('só %s escondido: o outro pedido continua',async(parte,visivel,ausente)=>{
 estado.escondidas.add(parte);
 const el=await render();
 const pedidos=el.querySelector('#enviar-pedidos')!;
 expect(pedidos.getAttribute('aria-label')).toBe('Nomeações');
 expect(pedidos.textContent).toContain(visivel);
 expect(pedidos.textContent).not.toContain(ausente);
});

it('panoramaEnviar escondido com um pedido visível mantém o atalho Iniciar para esse pedido',async()=>{
 estado.escondidas.add('panoramaEnviar').add('pedidoAbrirCelula');
 const el=await render();
 expect(el.querySelector('section[aria-label="Pessoas e histórico de Enviar"]')).toBeNull();
 const links=[...el.querySelectorAll('nav[aria-label="Ações de Enviar"] a')].map(a=>a.textContent);
 expect(links).toEqual(['Iniciar nomeação','Solicitar multiplicação em Minha Célula','Decidir na Central de Célula']);
});
