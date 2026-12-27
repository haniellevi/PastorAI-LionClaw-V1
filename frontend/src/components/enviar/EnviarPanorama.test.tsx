// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { EnviarPanorama } from './EnviarPanorama';
import { ApiError } from '@/lib/dashboard-api';
const mocks=vi.hoisted(()=>({people:vi.fn(),history:vi.fn()}));
/** Partes escondidas neste teste. Vazio = todas à mostra. */
const escondidas=vi.hoisted(()=>new Set<string>());
vi.mock('@/lib/hidden-features',()=>({isHidden:(parte:string)=>escondidas.has(parte)}));
vi.mock('@/lib/enviar-api',()=>({getEnviarPessoas:mocks.people,getEnviarHistorico:mocks.history}));
globalThis.IS_REACT_ACT_ENVIRONMENT=true;
let cleanup=()=>{};
afterEach(()=>{cleanup();vi.resetAllMocks();escondidas.clear()});
type Props=Partial<Parameters<typeof EnviarPanorama>[0]>;
const expired=()=>{};
async function render(canDecide=true,props:Props={}){
 const el=document.createElement('div');document.body.append(el);const root=createRoot(el);
 cleanup=()=>{act(()=>root.unmount());el.remove()};
 const draw=async(extra:Props={})=>act(async()=>root.render(<EnviarPanorama token="fake" onExpired={expired} canDecide={canDecide} {...props} {...extra}/>));
 await draw();
 return Object.assign(el,{draw});
}
const button=(el:HTMLElement,label:string)=>[...el.querySelectorAll('button')].find(b=>b.textContent===label);
const page=<T,>(items:T[],total=items.length)=>({available:true as const,items,total,page:1,page_size:25});
const unavailable={available:false as const};
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>{resolve=r});return {promise,resolve};}

// Contrato futuro: respostas 200 de /enviar continuam exibidas como hoje.
it('contrato futuro: lista formação e legado, navega histórico e busca com paginação',async()=>{
 mocks.people.mockResolvedValue(page([{id:'p',nome:'Pessoa sintética',origem:'legado',situacao:'pendente',apto_lider:false,pendencias:[{criterio:'uv',descricao:'UV indisponível'}],ultima_avaliacao:null}],30));
 mocks.history.mockResolvedValue(page([{id:'h',tipo:'nomear_lider',status:'aprovada',criada_em:'2026-10-18T12:00:00Z',decidido_em:null,celula_id:'c'}]));
 const el=await render();
 expect(el.textContent).toContain('origem legada, comprovação pendente');
 expect(el.textContent).toContain('UV indisponível');
 await act(async()=>button(el,'Próxima página')!.click());
 expect(mocks.people).toHaveBeenLastCalledWith('fake',expect.objectContaining({page:2}));
 await act(async()=>button(el,'Histórico')!.click());
 expect(el.textContent).toContain('Nomeação');
 expect(el.querySelector('a[href="#central-celula"]')).not.toBeNull();
});
it('falha de leitura não mostra estado vazio; permite repetir e mostra vazio real',async()=>{
 mocks.people.mockRejectedValueOnce(new Error('Falha sintética')).mockResolvedValue(page([]));
 const el=await render();
 expect(el.querySelector('[role="alert"]')?.textContent).toContain('Falha sintética');
 expect(el.textContent).not.toContain('Nenhuma pessoa neste filtro.');
 expect(el.textContent).not.toContain('indisponível nesta versão');
 await act(async()=>button(el,'Repetir consulta')!.click());
 expect(el.textContent).toContain('Nenhuma pessoa neste filtro.');
});

it.each([true, false])('contrato futuro: restringe decisão, origem e data da avaliação à coordenação (%s)', async canDecide=>{
 mocks.people.mockResolvedValue(page([{id:'p',nome:'Pessoa sintética',origem:'legado',situacao:'pendente',apto_lider:true,pendencias:[{criterio:'uv',descricao:'UV indisponível'}],ultima_avaliacao:{id:'a',decisao:'apto',criada_em:'2026-10-18T12:00:00Z',versao_regras:'regra-sintetica'}}]));
 const el=await render(canDecide);
 expect(el.textContent).toContain('Pessoa sintética');
 expect(el.textContent).toContain('UV indisponível');
 if(canDecide){
  expect(el.textContent).toContain('Última avaliação: apto em 18/10/2026');
  expect(el.textContent).toContain('origem legada, comprovação pendente');
 }else{
  expect(el.textContent).toContain('Apto a liderar');
  expect(el.textContent).not.toContain('Última avaliação');
  expect(el.textContent).not.toContain('origem legada');
  expect(el.textContent).not.toContain('18/10/2026');
  expect(el.textContent).not.toContain('regra-sintetica');
  expect(el.textContent).not.toContain('Sem avaliação registrada');
 }
});

it('404 da coleção de pessoas mostra indisponibilidade explícita sem zero, lista, busca, paginação ou repetir',async()=>{
 mocks.people.mockResolvedValue(unavailable);
 const signal=vi.fn();
 const el=await render(true,{onDisponibilidade:signal});
 const status=[...el.querySelectorAll('[role="status"]')].map(n=>n.textContent).join(' ');
 expect(status).toContain('Leitura de pessoas do Enviar indisponível nesta versão do servidor.');
 expect(status).toContain('Isso não significa que não haja pessoas aptas ou pendentes.');
 for(const text of ['0 pessoas','pessoas · Página','Nenhuma pessoa neste filtro.','Apto a liderar','Sem avaliação registrada','Última avaliação'])expect(el.textContent).not.toContain(text);
 expect(button(el,'Repetir consulta')).toBeUndefined();
 expect(button(el,'Próxima página')).toBeUndefined();
 expect(el.querySelector('form[role="search"]')).toBeNull();
 expect(el.querySelector('[role="alert"]')).toBeNull();
 for(const label of ['Pendências de formação','Aptos','Histórico'])expect(button(el,label)).toBeDefined();
 expect(el.querySelector('a[href="#minha-celula"]')).not.toBeNull();
 expect(el.querySelector('a[href="#central-celula"]')).not.toBeNull();
 expect(signal).toHaveBeenCalledWith('pessoas','indisponivel');
});

it('404 só no histórico é indisponibilidade própria; pessoas seguem com dados legítimos',async()=>{
 mocks.people.mockResolvedValue(page([{id:'p',nome:'Pessoa sintética',origem:null,situacao:'pendente',apto_lider:false,pendencias:[],ultima_avaliacao:null}]));
 mocks.history.mockResolvedValue(unavailable);
 const signal=vi.fn();
 const el=await render(false,{onDisponibilidade:signal});
 expect(el.textContent).toContain('Pessoa sintética');
 await act(async()=>button(el,'Histórico')!.click());
 expect(el.textContent).toContain('Histórico do Enviar indisponível nesta versão do servidor.');
 expect(el.textContent).toContain('Meus pedidos');
 expect(el.textContent).not.toContain('Central de Célula.');
 expect(el.textContent).not.toContain('Leitura de pessoas do Enviar indisponível');
 expect(el.textContent).not.toContain('Nenhum registro neste filtro.');
 expect(el.textContent).not.toContain('registros · Página');
 expect(signal.mock.calls).toEqual([['pessoas','disponivel'],['historico','indisponivel']]);
 await act(async()=>button(el,'Aptos')!.click());
 expect(el.textContent).toContain('Pessoa sintética');
 expect(el.textContent).not.toContain('indisponível nesta versão');
});

it('histórico indisponível cita a Central só para quem decide',async()=>{
 mocks.people.mockResolvedValue(page([]));
 mocks.history.mockResolvedValue(unavailable);
 const el=await render(true);
 await act(async()=>button(el,'Histórico')!.click());
 expect(el.textContent).toContain('Meus pedidos e na Central de Célula.');
});

it.each([[new ApiError(403,'Acesso restrito sintético'),'Acesso restrito sintético'],[new ApiError(500,'Falha interna sintética'),'Falha interna sintética'],[new TypeError('Failed to fetch'),'Failed to fetch']])('erro real (%s) mantém alerta e repetir, sinaliza erro sem deduzir indisponibilidade',async(error,message)=>{
 mocks.people.mockRejectedValue(error);
 const signal=vi.fn();
 const el=await render(true,{onDisponibilidade:signal});
 expect(el.querySelector('[role="alert"]')?.textContent).toContain(message);
 expect(button(el,'Repetir consulta')).toBeDefined();
 expect(el.textContent).not.toContain('indisponível nesta versão');
 expect(signal).toHaveBeenCalledWith('pessoas','erro');
 expect(signal).not.toHaveBeenCalledWith('pessoas','indisponivel');
});

it('recarga 404 → 200 mostra dados legítimos e limpa a indisponibilidade',async()=>{
 mocks.people.mockResolvedValueOnce(unavailable).mockResolvedValue(page([{id:'p',nome:'Pessoa futura',origem:null,situacao:'pendente',apto_lider:false,pendencias:[],ultima_avaliacao:null}]));
 const signal=vi.fn();
 const el=await render(true,{onDisponibilidade:signal});
 expect(el.textContent).toContain('indisponível nesta versão');
 await el.draw({reloadToken:1});
 expect(el.textContent).toContain('Pessoa futura');
 expect(el.textContent).not.toContain('indisponível nesta versão');
 expect(signal.mock.calls).toEqual([['pessoas','indisponivel'],['pessoas','disponivel']]);
});

it('resposta 404 atrasada de pessoas após troca para histórico não aparece nem sinaliza fora de hora',async()=>{
 const late=deferred<typeof unavailable>();
 mocks.people.mockReturnValueOnce(late.promise);
 mocks.history.mockResolvedValue(page([{id:'h',tipo:'multiplicacao',status:'aguardando',criada_em:'2026-10-18T12:00:00Z',decidido_em:null,celula_id:'c'}]));
 const signal=vi.fn();
 const el=await render(true,{onDisponibilidade:signal});
 await act(async()=>button(el,'Histórico')!.click());
 expect(el.textContent).toContain('Multiplicação');
 await act(async()=>late.resolve(unavailable));
 expect(el.textContent).not.toContain('Leitura de pessoas do Enviar indisponível');
 expect(el.textContent).toContain('Multiplicação');
 expect(signal.mock.calls).toEqual([['historico','disponivel']]);
});

it('callback novo a cada render não dispara nova consulta',async()=>{
 mocks.people.mockResolvedValue(page([]));
 const el=await render(true,{onDisponibilidade:()=>{}});
 await el.draw({onDisponibilidade:()=>{}});
 await el.draw({onDisponibilidade:()=>{}});
 expect(mocks.people).toHaveBeenCalledTimes(1);
});

it.each([
 [[],'Iniciar nomeação ou abertura'],
 [['pedidoAbrirCelula'],'Iniciar nomeação'],
 [['pedidoNomearLider'],'Iniciar abertura'],
 [['pedidoAbrirCelula','pedidoNomearLider'],null],
])('o atalho para os pedidos acompanha o que está à mostra (escondidos: %j)',async(partes,atalho)=>{
 partes.forEach(parte=>escondidas.add(parte));
 mocks.people.mockResolvedValue(page([]));
 const el=await render(true,{pedidosDisponiveis:true});
 const links=[...el.querySelectorAll('nav[aria-label="Ações de Enviar"] a')].map(a=>a.textContent);
 expect(links).toEqual([...(atalho?[atalho]:[]),'Solicitar multiplicação em Minha Célula','Decidir na Central de Célula']);
});

const ONDE_DECIDIR='A decisão sobre liderança fica na ficha da pessoa, com o administrador.';
it.each([true,false])('lista indisponível e nomeação escondida: diz onde fica a decisão sobre liderança (coordenação: %s)',async canDecide=>{
 escondidas.add('pedidoNomearLider');
 mocks.people.mockResolvedValue(unavailable);
 const el=await render(canDecide);
 // Primeiro o aviso, logo depois o que já funciona.
 expect(el.querySelector('[role="status"]')?.nextElementSibling?.textContent).toBe(ONDE_DECIDIR);
});
it('com a lista no ar ou com o pedido de nomeação devolvido, a frase não aparece',async()=>{
 escondidas.add('pedidoNomearLider');
 mocks.people.mockResolvedValueOnce(page([])).mockResolvedValue(unavailable);
 expect((await render()).textContent).not.toContain(ONDE_DECIDIR);
 cleanup();escondidas.clear();
 const el=await render();
 expect(el.textContent).toContain('indisponível nesta versão');
 expect(el.textContent).not.toContain(ONDE_DECIDIR);
});

it('panoramaEnviar escondido: não desenha o quadro nem consulta /enviar/pessoas ou /enviar/historico',async()=>{
 escondidas.add('panoramaEnviar');
 const signal=vi.fn();
 const el=await render(true,{onDisponibilidade:signal});
 expect(el.innerHTML).toBe('');
 expect(mocks.people).not.toHaveBeenCalled();
 expect(mocks.history).not.toHaveBeenCalled();
 expect(signal).not.toHaveBeenCalled();
});
