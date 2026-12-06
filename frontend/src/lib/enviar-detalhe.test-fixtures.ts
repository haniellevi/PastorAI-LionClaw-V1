/**
 * Fixtures SINTÉTICAS do detalhe de avaliação (CAP58c E2). Nenhum dado real.
 * `detalheV1Sintetico` simula o contrato v1 FUTURO (`enviar-detalhe-v1`), ainda
 * não publicado por nenhum backend; `detalheAntigoSintetico` simula o formato
 * antigo da main, que esta versão não reconhece.
 */
import type { DecisaoV1, DetalheV1 } from './enviar-detalhe';

export function decisaoV1Sintetica(overrides: Partial<DecisaoV1> = {}): DecisaoV1 {
  return {
    id: '00000000-0000-4000-8000-0000000000d1', ordem: 1, decisao: 'nao_apto', origem: 'avaliacao',
    motivo: 'Motivo sintético', tipo: 'nao_apto_no_momento',
    autor: { id: '00000000-0000-4000-8000-0000000000a1', nome: 'Autor sintético' },
    criada_em: '2026-12-01T12:00:00Z', versao_regras: 'enviar-sem-criterios-v0', retifica_avaliacao_id: null,
    ...overrides,
  };
}

export function detalheV1Sintetico(overrides: Partial<DetalheV1> = {}): DetalheV1 {
  return {
    contrato: 'enviar-detalhe-v1',
    pessoa: { id: 'synthetic', nome: 'Pessoa sintética', arquivada: false, csim: false },
    regras: { versao: 'enviar-sem-criterios-v0', status: 'criterios_indisponiveis' },
    criterios: [
      { criterio: 'uv', estado: 'nao_informada' },
      { criterio: 'cd', estado: 'nao_informada' },
      { criterio: 'reencontro', estado: 'nao_informada' },
    ],
    indicacao_administrativa: { apto_lider: false, prova_formacao: false, quem_altera: 'admin' },
    efeito_operacional: 'nenhum',
    decisoes: [],
    decisao_vigente: null,
    escrita: { estado: 'fechada', motivo: 'capacidade_desligada', opcoes: [] },
    ...overrides,
  };
}

/** Formato antigo (main): sem `contrato`. Deve ser exibido como não reconhecido. */
export const detalheAntigoSintetico = {
  pessoa_id: 'synthetic', nome: 'Pessoa sintética', apto_lider: false, origem: null,
  pendencias: { situacao: 'apto_para_avaliacao', status_regras: 'regra sintética', aviso_legado: null, pendencias: [] },
  avaliacoes: [],
};
