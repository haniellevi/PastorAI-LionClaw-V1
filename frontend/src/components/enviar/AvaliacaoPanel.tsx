'use client';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { SessionExpiredError } from '@/lib/api';
import { ApiError } from '@/lib/dashboard-api';
import { getAvaliacao, postAvaliacao, type DecisaoInput } from '@/lib/enviar-api';
import { isHidden, type HiddenFeature } from '@/lib/hidden-features';
import {
  lerDetalheAvaliacao, ROTULO_CRITERIO, ROTULO_MOTIVO_FECHADA, ROTULO_TIPO,
  type DetalheAvaliacao, type DetalheV1, type OpcaoEscrita,
} from '@/lib/enviar-detalhe';

// CAP58c E2: o painel só exibe o contrato `enviar-detalhe-v1`. Não deriva aptidão
// de `apto_lider` nem de ausência de dados; opções vêm só de `escrita.opcoes`.
// A linha Reencontro só repete `apto_lider`, a marca que o administrador grava no
// quadro Reencontro da ficha: os dois aparecem juntos e não podem se desmentir.
const ROTULO_OPCAO: Record<OpcaoEscrita, string> = {
  nao_apto: 'Registrar: não apto neste momento',
  reconhecer_legado: 'Reconhecer indicação administrativa existente',
  retificar_para_confirmacao: 'Retificar para confirmação da indicação administrativa',
};
const dataCurta = (iso: string) => new Date(iso).toLocaleDateString('pt-BR');
const situacaoCriterio = (criterio: DetalheV1['criterios'][number]['criterio'], marcado: boolean) =>
  criterio !== 'reencontro' ? 'não informada' : marcado ? 'marcado pelo administrador' : 'não marcado';
const CONFLITO = 'A decisão não foi confirmada, porque houve outra alteração ao mesmo tempo. O motivo foi mantido.';
const CRITERIO_ESCONDIDO: Partial<Record<DetalheV1['criterios'][number]['criterio'], HiddenFeature>> = {
  uv: 'universidadeVida',
  cd: 'capacitacaoDestino',
};

function corpoDaOpcao(opcao: OpcaoEscrita, detalhe: DetalheV1, motivo: string): Omit<DecisaoInput, 'id'> {
  if (opcao === 'nao_apto') return { decisao: 'nao_apto', origem: 'avaliacao', motivo };
  if (opcao === 'reconhecer_legado') return { decisao: 'apto', origem: 'legado', motivo };
  return { decisao: 'apto', origem: 'legado', motivo, retifica_avaliacao_id: detalhe.decisao_vigente!.id };
}

export function AvaliacaoPanel({ pessoaId, token, onExpired, onSaved, reloadToken = 0 }: {
  pessoaId: string; token: string; onExpired: () => void; onSaved?: () => void | Promise<void>;
  /** Mudou: relê a consulta sem apagar o motivo digitado (a ficha gravou algo que aparece aqui). */
  reloadToken?: number;
}) {
  const prefix = useId();
  const [data, setData] = useState<DetalheAvaliacao | null>(null);
  const [error, setError] = useState<{ message: string; retry: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [opcao, setOpcao] = useState<OpcaoEscrita | null>(null);
  const [motivo, setMotivo] = useState('');
  const [success, setSuccess] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Keep the exact id/content after uncertain transport; editing starts a new decision.
  const pending = useRef<DecisaoInput | null>(null);
  const load = useCallback(async () => lerDetalheAvaliacao(await getAvaliacao(token, pessoaId)), [token, pessoaId]);
  useEffect(() => {
    let active = true;
    load().then(value => {
      if (!active) return;
      setData(value);
      setError(prev => prev?.retry ? null : prev);
    }).catch(err => {
      if (!active) return;
      if (err instanceof SessionExpiredError) { onExpired(); return; }
      // Na releitura, o que estava à mostra pode não valer mais.
      setData(null);
      // 5xx e rede permitem repetir; 403/404/422 ficam como alerta (404 não vira indisponível).
      setError({ message: err instanceof Error ? err.message : 'Não foi possível carregar a avaliação.', retry: !(err instanceof ApiError) || err.status >= 500 });
    });
    return () => { active = false; };
  }, [load, onExpired, attempt, reloadToken]);

  const detalhe = data?.formato === 'v1' ? data.detalhe : null;
  const recebeDecisao = detalhe ? !detalhe.pessoa.arquivada && !detalhe.pessoa.csim : false;
  const opcoes = detalhe && recebeDecisao && detalhe.escrita.estado === 'habilitada' ? detalhe.escrita.opcoes : [];
  // Uma escolha que deixou de valer fica vazia: não vira outra decisão sozinha.
  const escolhida = opcao ? opcoes.find(o => o === opcao) ?? null : opcoes[0] ?? null;

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !detalhe || !escolhida || !motivo.trim()) return;
    const input = corpoDaOpcao(escolhida, detalhe, motivo.trim());
    const same = pending.current && JSON.stringify({ ...pending.current, id: '' }) === JSON.stringify({ ...input, id: '' });
    if (!same) pending.current = { ...input, id: crypto.randomUUID() };
    setBusy(true); setError(null); setSuccess(false);
    try {
      await postAvaliacao(token, pessoaId, pending.current!);
    } catch (err) {
      if (err instanceof SessionExpiredError) onExpired();
      else if (err instanceof ApiError && err.status === 409) await reloadAfterConflict(escolhida);
      else setError({ message: err instanceof Error ? err.message : 'Não foi possível registrar a avaliação.', retry: false });
      setBusy(false);
      return;
    }
    pending.current = null; setMotivo(''); setOpcao(null); setSuccess(true);
    // Registro confirmado; falha da releitura é erro de consulta (Repetir só refaz o GET).
    try {
      setData(await load());
    } catch (err) {
      if (err instanceof SessionExpiredError) { onExpired(); setBusy(false); return; }
      setData(null);
      setError({ message: `A decisão foi registrada, mas não foi possível atualizar a consulta das decisões: ${err instanceof Error ? err.message : 'erro desconhecido'}.`, retry: true });
    }
    try {
      await onSaved?.();
    } catch (err) {
      if (err instanceof SessionExpiredError) onExpired();
      else setError(prev => prev ?? { message: err instanceof Error ? err.message : 'Não foi possível atualizar o cadastro.', retry: false });
    } finally { setBusy(false); }
  }

  // Conflito: só libera repetir sobre o histórico relido. Motivo, opção e id do envio ficam.
  async function reloadAfterConflict(enviada: OpcaoEscrita) {
    setOpcao(enviada);
    try {
      setData(await load());
      setError({ message: `${CONFLITO} Confira o histórico antes de registrar de novo.`, retry: false });
    } catch (err) {
      if (err instanceof SessionExpiredError) { onExpired(); return; }
      setData(null);
      setError({ message: `${CONFLITO} Não foi possível atualizar o histórico: ${err instanceof Error ? err.message : 'erro desconhecido'}`, retry: true });
    }
  }

  const retry = () => { setError(null); setData(null); setAttempt(n => n + 1); };
  const ultima = detalhe?.decisao_vigente ?? null;
  const criteriosVisiveis = detalhe
    ? detalhe.criterios.filter(c => {
        const feature = CRITERIO_ESCONDIDO[c.criterio];
        return feature === undefined || !isHidden(feature);
      })
    : [];
  return <section className="card card-pad" aria-label="Avaliação de aptidão à liderança">
    <h3>Avaliação de aptidão à liderança</h3>
    {error ? <p role="alert">{error.message}</p> : null}
    {error?.retry && !data ? <button type="button" className="btn" onClick={retry}>Repetir consulta</button> : null}
    {success ? <p role="status">Decisão registrada. A liderança atual foi preservada.</p> : null}
    {!data && !error ? <p role="status">Carregando decisões…</p> : null}
    {data?.formato === 'nao_reconhecido' ? <p role="note">Formato de avaliação não reconhecido nesta versão; nada é mostrado como aptidão.</p> : null}
    {detalhe ? <>
      <h4>Decisões pastorais (sem verificação de formação)</h4>
      <ul aria-label="Critérios de formação">{criteriosVisiveis.map(c => <li key={c.criterio}>{ROTULO_CRITERIO[c.criterio]}: {situacaoCriterio(c.criterio, detalhe.indicacao_administrativa.apto_lider)}</li>)}</ul>
      <p>{detalhe.indicacao_administrativa.apto_lider ? 'Indicação administrativa: sim (não comprova formação)' : 'Sem indicação administrativa'}</p>
      <p>{ultima ? `Última decisão pastoral: ${ROTULO_TIPO[ultima.tipo]}` : 'Nenhuma decisão pastoral registrada.'}</p>
      <p role="note">Decisões pastorais registradas aqui ficam sem efeito na liderança: quem libera para liderar continua sendo o admin.</p>
      {!recebeDecisao ? <p>{detalhe.pessoa.arquivada ? ROTULO_MOTIVO_FECHADA.pessoa_arquivada : ROTULO_MOTIVO_FECHADA.pessoa_csim}</p>
        : detalhe.escrita.estado === 'fechada' ? <p>{detalhe.escrita.motivo ? ROTULO_MOTIVO_FECHADA[detalhe.escrita.motivo] : 'Registro de decisões indisponível.'}</p>
        : <form onSubmit={event => void submit(event)}>
          <fieldset disabled={busy}>
            <legend>Decisão da coordenação</legend>
            <div className="field"><label htmlFor={`${prefix}-decisao`}>Decisão</label>
              <select id={`${prefix}-decisao`} required value={escolhida ?? ''} onChange={e => setOpcao(e.target.value as OpcaoEscrita)}>
                {escolhida ? null : <option value="">Selecione a decisão…</option>}
                {opcoes.map(o => <option key={o} value={o}>{ROTULO_OPCAO[o]}</option>)}
              </select></div>
            {escolhida === 'retificar_para_confirmacao' && ultima ? <p>Corrige a decisão de {dataCurta(ultima.criada_em)}.</p> : null}
            <div className="field"><label htmlFor={`${prefix}-motivo`}>Motivo obrigatório</label>
              <textarea id={`${prefix}-motivo`} required maxLength={300} aria-describedby={`${prefix}-motivo-dica`} value={motivo} onChange={e => setMotivo(e.target.value)} />
              <p id={`${prefix}-motivo-dica`}>Visível só para a coordenação. Não escreva dado de saúde, família ou outro dado sensível.</p></div>
            <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Registrando…' : 'Registrar decisão'}</button>
          </fieldset>
        </form>}
      <details><summary>Histórico de decisões ({detalhe.decisoes.length})</summary>
        {detalhe.decisoes.length === 0 ? <p>Nenhuma decisão pastoral registrada.</p> : <ol>{detalhe.decisoes.map(row => {
          const corrigida = row.retifica_avaliacao_id ? detalhe.decisoes.find(d => d.id === row.retifica_avaliacao_id) : undefined;
          return <li key={row.id}>
            <p><strong>{ROTULO_TIPO[row.tipo]}</strong> · {new Date(row.criada_em).toLocaleString('pt-BR')}</p>
            {corrigida ? <p>Corrige a decisão de {dataCurta(corrigida.criada_em)}.</p> : null}
            <p>{row.motivo}</p><p>Responsável: {row.autor.nome ?? 'não identificado'} · Regras: {row.versao_regras}</p>
          </li>;
        })}</ol>}
      </details>
    </> : null}
  </section>;
}
