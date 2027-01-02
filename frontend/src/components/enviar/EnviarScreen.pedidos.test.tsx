// @vitest-environment jsdom
/** Pedidos de abrir célula e de nomear líder: quem abre ou fecha é o servidor, não as chaves antigas. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EnviarScreen } from './EnviarScreen';

const estado=vi.hoisted(()=>({roles:['pastor'] as string[],escondidas:new Set<string>(),servidorAberto:true,expire:vi.fn()}));
vi.mock('@/lib/hidden-features',()=>({isHidden:(parte:string)=>estado.escondidas.has(parte)}));
vi.mock('@/lib/auth-context',()=>({useAuth:()=>({token:'fake',user:{roles:estado.roles},expireSession:estado.expire})}));
vi.mock('@/lib/multiplicacoes-api',()=>({getMultiplicacoesList:async()=>({pendentes:[],registradas:[]})}));
vi.mock('@/lib/enviar-api',()=>({getEnviarPessoas:async()=>({available:false}),getEnviarHistorico:async()=>({available:false})}));
vi.mock('./PedidosLideranca',async()=>{
 const {useEffect}=await import('react');
 // Como o componente real: sem o "sim" do servidor não desenha nada e avisa que está indisponível.
 return {PedidosLideranca:({abertura,nomeacao,onDisponivel,revisaoCapacidade}:{
  abertura?:boolean; nomeacao?:boolean; onDisponivel:(valor:boolean)=>void; revisaoCapacidade?:number;
 })=>{
  const disponivel=estado.servidorAberto && Boolean(abertura || nomeacao);
  useEffect(()=>onDisponivel(disponivel),[disponivel,onDisponivel,revisaoCapacidade]);
  if(!disponivel) return null;
  return <>{abertura && <p>Formulário de abertura</p>}{nomeacao && <p>Formulário de nomeação</p>}</>;
 }};
});
vi.mock('../minha-celula/MyRequestsList',()=>({MyRequestsList:()=><p>Lista dos meus pedidos</p>}));
globalThis.IS_REACT_ACT_ENVIRONMENT=true;

let cleanup=()=>{};
// Como o painel vai ao ar hoje: panorama e chaves antigas de pedido escondidos.
beforeEach(()=>{
 estado.roles=['pastor'];
 estado.servidorAberto=true;
 estado.escondidas=new Set(['panoramaEnviar','pedidoAbrirCelula','pedidoNomearLider']);
});
afterEach(()=>cleanup());
async function render(){
 const el=document.createElement('div');document.body.append(el);const root=createRoot(el);
 cleanup=()=>{act(()=>root.unmount());el.remove()};
 await act(async()=>root.render(<EnviarScreen/>));
 return el;
}
const pedidosDe=(el:HTMLElement)=>el.querySelector('#enviar-pedidos')!;
const atalhos=(el:HTMLElement)=>[...el.querySelectorAll('nav[aria-label="Ações de Enviar"] a')].map(a=>a.textContent);
const atalhosSemPedido=(papel:string)=>papel==='lider_celula'
 ?['Solicitar multiplicação em Minha Célula']
 :['Solicitar multiplicação em Minha Célula','Decidir na Central de Célula'];
const comOsDois='Formulário de aberturaFormulário de nomeaçãoLista dos meus pedidos';

it.each(['admin','pastor','lider_celula'])('servidor fechado (%s): fica só a lista do que já foi pedido, sem Iniciar',async papel=>{
 estado.roles=[papel];
 estado.servidorAberto=false;
 const el=await render();
 expect(pedidosDe(el).getAttribute('aria-label')).toBe('Meus pedidos');
 expect(pedidosDe(el).textContent).toBe('Lista dos meus pedidos');
 expect(el.textContent).not.toMatch(/Formulário de|Iniciar (nomeação|abertura)/);
 expect(atalhos(el)).toEqual(atalhosSemPedido(papel));
 // Multiplicação continua à mostra.
 expect(el.querySelector('a[href="#minha-celula"]')?.textContent).toBe('Solicitar multiplicação em Minha Célula');
 expect(el.textContent).toContain('Nenhuma multiplicação aguardando decisão.');
});

it.each(['admin','pastor','lider_celula'])('servidor aberto (%s): os dois formulários e o atalho, mesmo com as chaves antigas escondidas',async papel=>{
 estado.roles=[papel];
 const el=await render();
 expect(pedidosDe(el).getAttribute('aria-label')).toBe('Nomeações');
 expect(pedidosDe(el).textContent).toBe(comOsDois);
 expect(atalhos(el)).toEqual(['Iniciar nomeação ou abertura',...atalhosSemPedido(papel)]);
});

it.each(['pedidoAbrirCelula','pedidoNomearLider'])('só %s escondido: o servidor aberto continua oferecendo os dois',async parte=>{
 estado.escondidas=new Set(['panoramaEnviar',parte]);
 const el=await render();
 expect(pedidosDe(el).textContent).toBe(comOsDois);
 expect(atalhos(el)[0]).toBe('Iniciar nomeação ou abertura');
});

it('o atalho e os formulários acompanham o servidor a cada Atualizar',async()=>{
 const el=await render();
 const atualizar=()=>act(async()=>[...el.querySelectorAll('button')].find(b=>b.textContent===' Atualizar')!.click());
 expect(atalhos(el)).toEqual(['Iniciar nomeação ou abertura',...atalhosSemPedido('pastor')]);
 estado.servidorAberto=false;
 await atualizar();
 expect(pedidosDe(el).getAttribute('aria-label')).toBe('Meus pedidos');
 expect(pedidosDe(el).textContent).toBe('Lista dos meus pedidos');
 expect(atalhos(el)).toEqual(atalhosSemPedido('pastor'));
 estado.servidorAberto=true;
 await atualizar();
 expect(pedidosDe(el).textContent).toBe(comOsDois);
 expect(atalhos(el)).toEqual(['Iniciar nomeação ou abertura',...atalhosSemPedido('pastor')]);
});
