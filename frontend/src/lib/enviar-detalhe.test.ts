import { describe, expect, it } from 'vitest';

import { lerDetalheAvaliacao } from './enviar-detalhe';
import { decisaoV1Sintetica, detalheAntigoSintetico, detalheV1Sintetico } from './enviar-detalhe.test-fixtures';

describe('lerDetalheAvaliacao (CAP58c E2)', () => {
  it('reconhece o contrato v1 e ordena decisões por ordem do servidor, mais recente primeiro', () => {
    const a = decisaoV1Sintetica({ id: 'a', ordem: 1 });
    const b = decisaoV1Sintetica({ id: 'b', ordem: 2, criada_em: '2020-01-01T00:00:00Z' });
    const result = lerDetalheAvaliacao(detalheV1Sintetico({ decisoes: [a, b], decisao_vigente: { id: 'b', decisao: 'nao_apto', origem: 'avaliacao', tipo: 'nao_apto_no_momento', criada_em: b.criada_em } }));
    expect(result.formato).toBe('v1');
    if (result.formato !== 'v1') return;
    expect(result.detalhe.decisoes.map(d => d.id)).toEqual(['b', 'a']);
  });

  it.each([
    ['formato antigo da main (sem contrato)', detalheAntigoSintetico],
    ['outro contrato', { ...detalheV1Sintetico(), contrato: 'enviar-detalhe-v2' }],
    ['null', null],
    ['texto', 'ok'],
    ['tipo de decisão desconhecido', detalheV1Sintetico({ decisoes: [{ ...decisaoV1Sintetica(), tipo: 'apto' as never }] })],
    ['opção de escrita desconhecida', detalheV1Sintetico({ escrita: { estado: 'habilitada', motivo: null, opcoes: ['apto_livre' as never] } })],
    ['motivo de escrita desconhecido', detalheV1Sintetico({ escrita: { estado: 'fechada', motivo: 'outro' as never, opcoes: [] } })],
    ['critério informado (não existe neste corte)', detalheV1Sintetico({ criterios: [{ criterio: 'uv', estado: 'concluida' as never }, { criterio: 'cd', estado: 'nao_informada' }, { criterio: 'reencontro', estado: 'nao_informada' }] })],
    ['efeito operacional diferente de nenhum', { ...detalheV1Sintetico(), efeito_operacional: 'libera' }],
    ['indicação sem apto_lider booleano', { ...detalheV1Sintetico(), indicacao_administrativa: { apto_lider: 'sim' } }],
    ['decisões sem vigente', detalheV1Sintetico({ decisoes: [decisaoV1Sintetica()] })],
    ['fechada com opções', detalheV1Sintetico({ escrita: { estado: 'fechada', motivo: 'capacidade_desligada', opcoes: ['nao_apto'] } })],
    ['vigente que não é a de maior ordem', detalheV1Sintetico({ decisoes: [decisaoV1Sintetica({ id: 'a', ordem: 1 }), decisaoV1Sintetica({ id: 'b', ordem: 2 })], decisao_vigente: { id: 'a', decisao: 'nao_apto', origem: 'avaliacao', tipo: 'nao_apto_no_momento', criada_em: '2026-12-01T12:00:00Z' } })],
  ])('não reconhece %s', (_name, raw) => {
    expect(lerDetalheAvaliacao(raw)).toEqual({ formato: 'nao_reconhecido' });
  });
});
