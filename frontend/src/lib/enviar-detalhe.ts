/**
 * CAP58c E2: leitura do detalhe de avaliação por contrato explícito.
 *
 * Só `contrato: "enviar-detalhe-v1"` com forma completa e coerente é exibido.
 * Qualquer outro formato (inclusive o antigo, sem `contrato`) vira
 * `nao_reconhecido`: nada é mostrado como aptidão e nenhum formulário aparece.
 * O FE não deriva aptidão de `apto_lider` nem de ausência de dados, e não
 * recalcula autoridade: opções de registro vêm só de `escrita.opcoes`.
 * Módulo puro (sem rede) para que os testes dos callers passem pelo parser real.
 */

export const CONTRATO_DETALHE_V1 = 'enviar-detalhe-v1';

export type TipoDecisao = 'nao_apto_no_momento' | 'confirma_indicacao_administrativa';
export type OpcaoEscrita = 'nao_apto' | 'reconhecer_legado' | 'retificar_para_confirmacao';
export type MotivoEscrita =
  | 'capacidade_desligada' | 'pessoa_arquivada' | 'pessoa_csim'
  | 'autoavaliacao' | 'sem_vinculo_pessoa' | 'autor_de_solicitacao_pendente';

export interface DecisaoV1 {
  id: string;
  ordem: number;
  decisao: 'apto' | 'nao_apto';
  origem: 'avaliacao' | 'legado';
  motivo: string;
  tipo: TipoDecisao;
  autor: { id: string; nome: string | null };
  criada_em: string;
  versao_regras: string;
  retifica_avaliacao_id: string | null;
}

export interface DetalheV1 {
  contrato: typeof CONTRATO_DETALHE_V1;
  pessoa: { id: string; nome: string; arquivada: boolean; csim: boolean };
  regras: { versao: string; status: string };
  criterios: { criterio: 'uv' | 'cd' | 'reencontro'; estado: 'nao_informada' }[];
  indicacao_administrativa: { apto_lider: boolean; prova_formacao: false; quem_altera: string };
  efeito_operacional: 'nenhum';
  decisoes: DecisaoV1[];
  decisao_vigente: null | Pick<DecisaoV1, 'id' | 'decisao' | 'origem' | 'tipo' | 'criada_em'>;
  escrita: { estado: 'fechada' | 'habilitada'; motivo: MotivoEscrita | null; opcoes: OpcaoEscrita[] };
}

export type DetalheAvaliacao = { formato: 'v1'; detalhe: DetalheV1 } | { formato: 'nao_reconhecido' };

const TIPOS: readonly string[] = ['nao_apto_no_momento', 'confirma_indicacao_administrativa'];
const OPCOES: readonly string[] = ['nao_apto', 'reconhecer_legado', 'retificar_para_confirmacao'];
const MOTIVOS: readonly string[] = ['capacidade_desligada', 'pessoa_arquivada', 'pessoa_csim', 'autoavaliacao', 'sem_vinculo_pessoa', 'autor_de_solicitacao_pendente'];
const CRITERIOS = ['uv', 'cd', 'reencontro'] as const;
const NAO_RECONHECIDO: DetalheAvaliacao = { formato: 'nao_reconhecido' };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';

function isDecisao(v: unknown): v is DecisaoV1 {
  if (!isObj(v) || !isStr(v.id) || !Number.isSafeInteger(v.ordem) || !isStr(v.motivo) || !isStr(v.criada_em) || !isStr(v.versao_regras)) return false;
  if (!isStr(v.tipo) || !TIPOS.includes(v.tipo)) return false;
  // [C1] o par armazenado precisa casar com o tipo exibido.
  const par = v.tipo === 'nao_apto_no_momento' ? v.decisao === 'nao_apto' && v.origem === 'avaliacao' : v.decisao === 'apto' && v.origem === 'legado';
  if (!par) return false;
  if (!isObj(v.autor) || !isStr(v.autor.id) || !(v.autor.nome === null || isStr(v.autor.nome))) return false;
  return v.retifica_avaliacao_id === null || isStr(v.retifica_avaliacao_id);
}

export function lerDetalheAvaliacao(raw: unknown): DetalheAvaliacao {
  if (!isObj(raw) || raw.contrato !== CONTRATO_DETALHE_V1) return NAO_RECONHECIDO;
  const { pessoa, regras, criterios, indicacao_administrativa: ind, efeito_operacional, decisoes, decisao_vigente: vigente, escrita } = raw;
  if (!isObj(pessoa) || !isStr(pessoa.id) || !isStr(pessoa.nome) || !isBool(pessoa.arquivada) || !isBool(pessoa.csim)) return NAO_RECONHECIDO;
  if (!isObj(regras) || !isStr(regras.versao) || !isStr(regras.status)) return NAO_RECONHECIDO;
  if (!Array.isArray(criterios) || criterios.length !== CRITERIOS.length
    || !criterios.every((c, i) => isObj(c) && c.criterio === CRITERIOS[i] && c.estado === 'nao_informada')) return NAO_RECONHECIDO;
  if (!isObj(ind) || !isBool(ind.apto_lider) || ind.prova_formacao !== false) return NAO_RECONHECIDO;
  if (efeito_operacional !== 'nenhum') return NAO_RECONHECIDO;
  if (!Array.isArray(decisoes) || !decisoes.every(isDecisao)) return NAO_RECONHECIDO;
  const ordenadas = [...decisoes].sort((a, b) => b.ordem - a.ordem);
  if (new Set(ordenadas.map(d => d.ordem)).size !== ordenadas.length) return NAO_RECONHECIDO;
  // [C3] vigente = maior `ordem` do servidor; incoerência não é exibida.
  const topo = ordenadas[0];
  if (topo ? !isObj(vigente) || vigente.id !== topo.id || vigente.tipo !== topo.tipo : vigente !== null) return NAO_RECONHECIDO;
  if (!isObj(escrita) || (escrita.estado !== 'fechada' && escrita.estado !== 'habilitada')) return NAO_RECONHECIDO;
  if (!(escrita.motivo === null || (isStr(escrita.motivo) && MOTIVOS.includes(escrita.motivo)))) return NAO_RECONHECIDO;
  if (!Array.isArray(escrita.opcoes) || !escrita.opcoes.every(o => isStr(o) && OPCOES.includes(o))) return NAO_RECONHECIDO;
  if (new Set(escrita.opcoes).size !== escrita.opcoes.length) return NAO_RECONHECIDO;
  if (escrita.estado === 'fechada' && escrita.opcoes.length > 0) return NAO_RECONHECIDO;
  if (escrita.estado === 'habilitada' && (escrita.opcoes.length === 0 || escrita.motivo !== null)) return NAO_RECONHECIDO;
  // Coerência mínima do contrato (§2.2/[C2]); não recalcula autoridade, só recusa forma impossível.
  const confirmacoes = escrita.opcoes.filter(o => o === 'reconhecer_legado' || o === 'retificar_para_confirmacao');
  if (confirmacoes.length > 1 || (confirmacoes.length === 1 && !ind.apto_lider)) return NAO_RECONHECIDO;
  if (escrita.opcoes.includes('retificar_para_confirmacao') && topo?.tipo !== 'nao_apto_no_momento') return NAO_RECONHECIDO;
  const detalhe = { ...(raw as unknown as DetalheV1), decisoes: ordenadas };
  return { formato: 'v1', detalhe };
}

export const ROTULO_TIPO: Record<TipoDecisao, string> = {
  nao_apto_no_momento: 'Não apto neste momento (decisão pastoral)',
  confirma_indicacao_administrativa: 'Confirmou a indicação administrativa (não comprova formação)',
};

export const ROTULO_MOTIVO_FECHADA: Record<MotivoEscrita, string> = {
  capacidade_desligada: 'Registro de decisões ainda não liberado.',
  pessoa_arquivada: 'Pessoa arquivada: não recebe novas decisões.',
  pessoa_csim: 'Pessoa CSIM: não recebe novas decisões.',
  autoavaliacao: 'Não é permitido registrar decisão sobre a própria pessoa.',
  sem_vinculo_pessoa: 'Vincule seu usuário a uma pessoa da igreja para registrar decisões.',
  autor_de_solicitacao_pendente: 'Autor de solicitação pendente não pode registrar decisão sobre esta pessoa.',
};

export const ROTULO_CRITERIO: Record<(typeof CRITERIOS)[number], string> = { uv: 'UV', cd: 'CD', reencontro: 'Reencontro' };
