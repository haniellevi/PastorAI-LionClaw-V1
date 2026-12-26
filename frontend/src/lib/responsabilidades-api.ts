import { ApiError, authedFetch, readDetail } from './dashboard-api';
import { isHidden, type HiddenFeature } from './hidden-features';

const TODOS_SETORES = {
  atendimento: 'Atendimento', consolidacao: 'Consolidação', central_celulas: 'Central de Células',
  universidade_vida: 'Universidade da Vida', capacitacao_destino: 'Capacitação Destino',
  agenda: 'Agenda', conhecimento_oficial: 'Conhecimento oficial',
} as const;
export type Setor = keyof typeof TODOS_SETORES;

const SETOR_ESCONDIDO: Partial<Record<Setor, HiddenFeature>> = {
  universidade_vida: 'universidadeVida',
  capacitacao_destino: 'capacitacaoDestino',
};

function setorEscondido(key: string): boolean {
  const feature = SETOR_ESCONDIDO[key as Setor];
  return feature !== undefined && isHidden(feature);
}

/** Setores visíveis para escolha; os escondidos somem da listagem, mas mantêm o rótulo para registros antigos. */
export const SETORES: Readonly<typeof TODOS_SETORES> = new Proxy(TODOS_SETORES, {
  ownKeys(target) {
    return Reflect.ownKeys(target).filter(
      key => typeof key !== 'string' || !setorEscondido(key),
    );
  },
  getOwnPropertyDescriptor(target, prop) {
    if (typeof prop === 'string' && setorEscondido(prop)) return undefined;
    return Reflect.getOwnPropertyDescriptor(target, prop);
  },
});
export interface Responsabilidade {
  id: string; pessoa_id: string; setor: Setor; inicio: string; fim: string | null;
  encerrada_em: string | null;
  /** Campos da retificação (R4). Backend anterior não os envia: a linha segue o contrato antigo. */
  anulada_em?: string | null; anulada_por?: string | null; anulacao_motivo?: string | null; retifica_id?: string | null;
}
export interface Atribuicao { pessoa_id: string; setor: Setor; inicio: string; fim: string | null }
export const PAGE_SIZE = 25;
async function request<T>(token: string, path: string, options?: RequestInit): Promise<T> {
  const res = await authedFetch(token, `/responsabilidades${path}`, options);
  if (!res.ok) throw new ApiError(res.status, await readDetail(res) ?? 'Não foi possível consultar responsabilidades.');
  return res.json();
}
/** Sinal de versão: esta tela entende linha anulada. Sem ele o servidor omite as anuladas e
 * não oferece escrita, para proteger abas antigas. Não é autorização. */
const CIENTE = 'ciente_anulacao';
export function listarResponsabilidades(token: string, query: { setor: Setor | ''; offset: number }, signal?: AbortSignal) {
  // One extra row tells the UI whether there is another page without a total endpoint.
  const params = new URLSearchParams({ limit: String(PAGE_SIZE + 1), offset: String(query.offset), [CIENTE]: 'true' });
  if (query.setor) params.set('setor', query.setor);
  return request<Responsabilidade[]>(token, `?${params}`, { signal });
}
/** Estado declarado pelo servidor; a UI nunca deduz a capacidade de escrita. */
export interface Capacidades { escrita_habilitada: boolean; retificacao_disponivel: boolean }
export async function consultarCapacidades(token: string, signal?: AbortSignal): Promise<Capacidades> {
  const data = await request<unknown>(token, `/capacidades?${CIENTE}=true`, { signal });
  const caps = data as Partial<Capacidades> | null;
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)
    || typeof caps.escrita_habilitada !== 'boolean' || typeof caps.retificacao_disponivel !== 'boolean') {
    throw new ApiError(502, 'Resposta inesperada ao consultar capacidades.');
  }
  return { escrita_habilitada: caps.escrita_habilitada, retificacao_disponivel: caps.retificacao_disponivel };
}
export const atribuirResponsabilidade = (token: string, input: Atribuicao) =>
  request<Responsabilidade>(token, '', { method: 'POST', body: JSON.stringify(input) });
export interface Retificacao { motivo: string; correcao?: Atribuicao }
export interface RetificacaoResultado { anulada: Responsabilidade; correcao: Responsabilidade | null }
/** Anulação auditada; autor e hora vêm do servidor. Correção opcional na mesma transação. */
export const retificarResponsabilidade = (token: string, id: string, input: Retificacao) =>
  request<RetificacaoResultado>(token, `/${encodeURIComponent(id)}/retificar`, { method: 'POST', body: JSON.stringify(input) });
export const encerrarResponsabilidade = (token: string, id: string, fim: string) =>
  request<Responsabilidade>(token, `/${encodeURIComponent(id)}/encerrar`, { method: 'POST', body: JSON.stringify({ fim }) });

export function hojeSaoPaulo(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (type: string) => parts.find(p => p.type === type)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
/** Data da anulação no dia civil de São Paulo (dd/mm/aaaa), ou null se a linha não foi anulada. */
export function anuladaEm(row: Responsabilidade): string | null {
  if (!row.anulada_em) return null;
  return hojeSaoPaulo(new Date(row.anulada_em)).split('-').reverse().join('/');
}
export function vigencia(row: Responsabilidade, hoje: string): string {
  if (row.anulada_em) return 'Anulada';
  if (row.fim && row.fim <= hoje) return 'Encerrada';
  return row.inicio > hoje ? 'Programada' : 'Vigente';
}
