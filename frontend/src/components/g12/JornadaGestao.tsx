"use client";

import { useEffect, useRef, useState } from "react";
import { SessionExpiredError } from "@/lib/api";
import { ApiError } from "@/lib/dashboard-api";
import { buscarJornada, definirLiderMinisterial, moverNaJornada, type EtapaJornada, type PessoaJornada } from "@/lib/g12-api";

export function JornadaGestao({ token, onSaved, onExpired }: {
  token: string; onSaved: () => void; onExpired: () => void;
}) {
  const [pessoas, setPessoas] = useState<PessoaJornada[]>([]);
  const [lideres, setLideres] = useState<PessoaJornada[]>([]);
  const [id, setId] = useState("");
  const [liderId, setLiderId] = useState("");
  const [etapa, setEtapa] = useState<EtapaJornada>("discipular");
  const [mensagem, setMensagem] = useState("");
  const [indisponivel, setIndisponivel] = useState(false);
  const [ocupado, setOcupado] = useState(false);
  const ativo = useRef<AbortController | null>(null);
  useEffect(() => () => { ativo.current?.abort(); }, []);

  async function executar(acao: (signal: AbortSignal) => Promise<void>, busca = false) {
    if (ativo.current && !ativo.current.signal.aborted) return;
    const controller = new AbortController();
    ativo.current = controller;
    setOcupado(true);
    setMensagem("");
    try {
      await acao(controller.signal);
    } catch (erro) {
      if (controller.signal.aborted) return;
      if (erro instanceof SessionExpiredError) onExpired();
      else if (busca && erro instanceof ApiError && erro.status === 404) setIndisponivel(true);
      else setMensagem(erro instanceof Error ? erro.message : "Não foi possível concluir a operação.");
    } finally {
      if (!controller.signal.aborted) {
        ativo.current = null;
        setOcupado(false);
      }
    }
  }

  function busca(lider: boolean, q: string) {
    return executar(async signal => {
      const lista = await buscarJornada(token, q, lider, signal);
      if (signal.aborted) return;
      if (lider) {
        setLideres(lista);
        setLiderId("");
      } else {
        setPessoas(lista);
        setId("");
      }
      if (!lista.length) setMensagem("Nenhuma pessoa encontrada.");
    }, true);
  }

  function salvar(lider: boolean) {
    return executar(async signal => {
      if (lider) await definirLiderMinisterial(token, id, liderId, signal);
      else {
        const resultado = await moverNaJornada(token, id, etapa, signal);
        if (!signal.aborted) setPessoas(lista => lista.map(pessoa =>
          pessoa.id === id ? { ...pessoa, etapa: resultado.etapa } : pessoa
        ));
      }
      if (signal.aborted) return;
      setMensagem(lider ? "Líder ministerial atualizado." : "Etapa atualizada.");
      onSaved();
    });
  }

  return <section className="card card-pad" aria-label="Gerenciar Jornada">
    <h3>Gerenciar Jornada</h3>
    {indisponivel ? <p role="status">A gestão da Jornada não está disponível nesta versão do servidor.</p> : <>
      <form className="actions" onSubmit={event => {
        event.preventDefault();
        void busca(false, String(new FormData(event.currentTarget).get("q") ?? ""));
      }}>
        <label>Buscar pessoa <input name="q" type="search" maxLength={100} /></label>
        <button className="btn" disabled={ocupado}>Buscar</button>
      </form>
      {pessoas.length > 0 ? <label>Pessoa <select value={id} onChange={event => { setId(event.target.value); setLiderId(""); }} disabled={ocupado}>
        <option value="">Selecione</option>
        {pessoas.map(pessoa => <option key={pessoa.id} value={pessoa.id}>{pessoa.nome}{pessoa.etapa ? ` (${pessoa.etapa})` : ""}</option>)}
      </select></label> : null}
      {id ? <>
        <div className="actions">
          <label>Etapa <select value={etapa} onChange={event => setEtapa(event.target.value as EtapaJornada)} disabled={ocupado}>
            <option value="discipular">Discipular</option><option value="enviar">Enviar</option>
          </select></label>
          <button className="btn" type="button" onClick={() => void salvar(false)} disabled={ocupado}>Salvar etapa</button>
        </div>
        <form className="actions" onSubmit={event => {
          event.preventDefault();
          void busca(true, String(new FormData(event.currentTarget).get("q") ?? ""));
        }}>
          <label>Buscar líder com Reencontro <input name="q" type="search" maxLength={100} /></label>
          <button className="btn" disabled={ocupado}>Buscar líderes</button>
        </form>
        {lideres.some(lider => lider.id !== id) ? <div className="actions">
          <label>Líder ministerial <select value={liderId} onChange={event => setLiderId(event.target.value)} disabled={ocupado}>
            <option value="">Selecione</option>
            {lideres.filter(lider => lider.id !== id).map(lider => <option value={lider.id} key={lider.id}>{lider.nome}</option>)}
          </select></label>
          <button type="button" className="btn" disabled={ocupado || !liderId} onClick={() => void salvar(true)}>Salvar líder</button>
        </div> : null}
      </> : null}
      <p role="status">{ocupado ? "Aguarde…" : mensagem}</p>
    </>}
  </section>;
}
