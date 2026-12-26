import { afterEach, expect, it, vi } from 'vitest';
import { anuladaEm, atribuirResponsabilidade, consultarCapacidades, encerrarResponsabilidade, hojeSaoPaulo, listarResponsabilidades, retificarResponsabilidade, SETORES, vigencia, type Responsabilidade } from './responsabilidades-api';
import { canSee } from './permissions';
const mocks = vi.hoisted(() => ({ transport: vi.fn(), escondidas: new Set<string>(['universidadeVida', 'capacitacaoDestino']) }));
const transport = mocks.transport;
vi.mock('./dashboard-api', async original => ({ ...await original<object>(), authedFetch: mocks.transport }));
vi.mock('./hidden-features', () => ({ isHidden: (parte: string) => mocks.escondidas.has(parte) }));
afterEach(() => { vi.clearAllMocks(); mocks.escondidas = new Set(['universidadeVida', 'capacitacaoDestino']); });
it('envia filtro/paginação e mutações autenticadas sem excluir histórico', async () => {
 transport.mockResolvedValue(new Response('[]', { status: 200 }));
 await listarResponsabilidades('fake', { setor: 'agenda', offset: 25 });
 expect(transport).toHaveBeenCalledWith('fake', '/responsabilidades?limit=26&offset=25&ciente_anulacao=true&setor=agenda', { signal: undefined });
 transport.mockImplementation(async () => new Response('{}', { status: 200 }));
 await atribuirResponsabilidade('fake', { pessoa_id: 'synthetic', setor: 'agenda', inicio: '2026-10-21', fim: null });
 expect(transport).toHaveBeenLastCalledWith('fake', '/responsabilidades', expect.objectContaining({ method: 'POST' }));
 await encerrarResponsabilidade('fake', 'synthetic', '2026-10-22');
 expect(transport).toHaveBeenLastCalledWith('fake', '/responsabilidades/synthetic/encerrar', expect.objectContaining({ method: 'POST', body: '{"fim":"2026-10-22"}' }));
});
it('propaga o erro de domínio sem anunciar sucesso', async () => {
 transport.mockResolvedValue(new Response('{"detail":"Fim não pode ser retroativo"}', { status: 422 }));
 await expect(encerrarResponsabilidade('fake', 'synthetic', '2026-01-01')).rejects.toThrow('Fim não pode ser retroativo');
});
it('respeita a virada do dia em São Paulo e o fim exclusivo', () => {
 expect(hojeSaoPaulo(new Date('2026-10-21T02:59:59Z'))).toBe('2026-10-20');
 expect(hojeSaoPaulo(new Date('2026-10-21T03:00:00Z'))).toBe('2026-10-21');
 const row = { inicio: '2026-10-21', fim: '2026-10-23' } as Responsabilidade;
 expect(vigencia(row, '2026-10-20')).toBe('Programada');
 expect(vigencia(row, '2026-10-21')).toBe('Vigente');
 expect(vigencia(row, '2026-10-23')).toBe('Encerrada');
});
it('mostra a tela a pastor com matriz existente da Central; rejeita concessão a membro', () => {
 expect(canSee('responsabilidades', ['pastor'], { pastor: ['central-celula'] })).toBe(true);
 expect(canSee('responsabilidades', ['pastor'], { pastor: ['dashboard'] })).toBe(false);
 expect(canSee('responsabilidades', ['membro'], { membro: ['responsabilidades'] })).toBe(false);
 expect(canSee('responsabilidades', ['admin'], {})).toBe(true);
});
it('consulta capacidades do servidor e recusa resposta fora do contrato', async () => {
 transport.mockResolvedValue(new Response('{"escrita_habilitada":false,"retificacao_disponivel":false}', { status: 200 }));
 await expect(consultarCapacidades('fake')).resolves.toEqual({ escrita_habilitada: false, retificacao_disponivel: false });
 // Sinal de versão: sem ele o servidor omite anuladas e não oferece escrita.
 expect(transport).toHaveBeenCalledWith('fake', '/responsabilidades/capacidades?ciente_anulacao=true', { signal: undefined });
 transport.mockResolvedValue(new Response('[]', { status: 200 }));
 await expect(consultarCapacidades('fake')).rejects.toThrow('Resposta inesperada');
 transport.mockResolvedValue(new Response('{"detail":"Not Found"}', { status: 404 }));
 await expect(consultarCapacidades('fake')).rejects.toMatchObject({ status: 404 });
});
it('preserva a mensagem do servidor quando a escrita está fechada', async () => {
 transport.mockResolvedValue(new Response('{"detail":"O registro de responsabilidades ainda não foi habilitado. A consulta continua disponível."}', { status: 503 }));
 await expect(atribuirResponsabilidade('fake', { pessoa_id: 'synthetic', setor: 'agenda', inicio: '2026-10-21', fim: null })).rejects.toMatchObject({ status: 503, message: expect.stringContaining('ainda não foi habilitado') });
});
it('retifica pela rota própria, sem campos de autoria ou hora vindos do cliente', async () => {
 transport.mockImplementation(async () => new Response('{"anulada":{},"correcao":null}', { status: 200 }));
 await retificarResponsabilidade('fake', 'synthetic', { motivo: 'Lançamento na Pessoa errada' });
 expect(transport).toHaveBeenLastCalledWith('fake', '/responsabilidades/synthetic/retificar', expect.objectContaining({ method: 'POST', body: '{"motivo":"Lançamento na Pessoa errada"}' }));
 await retificarResponsabilidade('fake', 'synthetic', { motivo: 'Lançamento na Pessoa errada', correcao: { pessoa_id: 'p2', setor: 'agenda', inicio: '2026-10-21', fim: null } });
 expect(JSON.parse(transport.mock.lastCall![2].body)).toEqual({ motivo: 'Lançamento na Pessoa errada', correcao: { pessoa_id: 'p2', setor: 'agenda', inicio: '2026-10-21', fim: null } });
 transport.mockResolvedValue(new Response('{"detail":"Responsabilidade já anulada"}', { status: 409 }));
 await expect(retificarResponsabilidade('fake', 'synthetic', { motivo: 'Lançamento na Pessoa errada' })).rejects.toMatchObject({ status: 409, message: 'Responsabilidade já anulada' });
});
it('linha anulada não é vigente; backend anterior sem os campos mantém o contrato antigo', () => {
 const legado = { inicio: '2026-10-21', fim: null } as Responsabilidade;
 expect(vigencia(legado, '2026-10-21')).toBe('Vigente');
 expect(anuladaEm(legado)).toBeNull();
 const anulada = { ...legado, anulada_em: '2026-12-04T02:30:00Z', anulada_por: 'u1', anulacao_motivo: 'Lançamento na Pessoa errada' } as Responsabilidade;
 expect(vigencia(anulada, '2026-10-21')).toBe('Anulada');
 expect(anuladaEm(anulada)).toBe('03/12/2026');
});

it('esconde Universidade da Vida e Capacitação Destino da lista de setores enquanto ocultas e preserva rótulo histórico', () => {
 expect(Object.keys(SETORES)).toEqual(['atendimento', 'consolidacao', 'central_celulas', 'agenda', 'conhecimento_oficial']);
 expect(Object.values(SETORES)).not.toContain('Universidade da Vida');
 expect(Object.values(SETORES)).not.toContain('Capacitação Destino');
 // Registros antigos continuam com rótulo legível.
 expect(SETORES.universidade_vida).toBe('Universidade da Vida');
 expect(SETORES.capacitacao_destino).toBe('Capacitação Destino');

 // Volta sozinho conforme cada chave é liberada.
 mocks.escondidas.delete('universidadeVida');
 expect(Object.keys(SETORES)).toEqual(['atendimento', 'consolidacao', 'central_celulas', 'universidade_vida', 'agenda', 'conhecimento_oficial']);
 mocks.escondidas.delete('capacitacaoDestino');
 expect(Object.keys(SETORES)).toEqual(['atendimento', 'consolidacao', 'central_celulas', 'universidade_vida', 'capacitacao_destino', 'agenda', 'conhecimento_oficial']);
});
