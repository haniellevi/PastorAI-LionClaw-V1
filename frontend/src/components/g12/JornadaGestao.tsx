"use client";

import { useEffect, useRef, useState } from "react";
import "./jornada-gestao.css";
import { SessionExpiredError } from "@/lib/api";
import { ApiError } from "@/lib/dashboard-api";
import { buscarJornada, definirLiderMinisterial, moverNaJornada, type PessoaJornada } from "@/lib/g12-api";

export function JornadaGestao({ token, onSaved, onExpired }: {
  token: string; onSaved: () => void; onExpired: () => void;
}) {
  const [pessoas, setPessoas] = useState<PessoaJornada[]>([]);
  const [lideres, setLideres] = useState<PessoaJornada[]>([]);
  const [id, setId] = useState("");
  const [liderId, setLiderId] = useState("");
  const [etapa, setEtapa] = useState<string>("");
  const [mensagem, setMensagem] = useState<{ operacao: string; texto: string; erro?: boolean } | null>(null);
  const aviso = useRef<HTMLDivElement>(null);
  useEffect(() => { if (mensagem) aviso.current?.scrollIntoView?.({ block: "nearest" }); }, [mensagem]);
  const pessoaAtual = pessoas.find(pessoa => pessoa.id === id);
  const labels: Record<string, string> = { ganhar: "Ganhar", consolidar: "Consolidar", discipular: "Discipular", enviar: "Enviar" };
  function feedback(operacao: string) { return mensagem?.operacao === operacao ? <div ref={aviso} className={mensagem.erro ? "error-banner" : "info-banner"} role={mensagem.erro ? "alert" : "status"}>{mensagem.texto}</div> : null; }
  const [indisponivel, setIndisponivel] = useState(false);
  const [ocupado, setOcupado] = useState(false);
  const ativo = useRef<AbortController | null>(null);
  useEffect(() => () => { ativo.current?.abort(); }, []);

  async function executar(acao: (signal: AbortSignal) => Promise<void>, operacao: string, busca = false) {
    if (ativo.current && !ativo.current.signal.aborted) return;
    const controller = new AbortController();
    ativo.current = controller;
    setOcupado(true);
    setMensagem(null);
    try {
      await acao(controller.signal);
    } catch (erro) {
      if (controller.signal.aborted) return;
      if (erro instanceof SessionExpiredError) onExpired();
      else if (busca && erro instanceof ApiError && erro.status === 404) setIndisponivel(true);
      else setMensagem({ operacao, erro: true, texto: erro instanceof Error ? erro.message : "Não foi possível concluir a operação." });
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
      if (lider && !lista.some(pessoa => pessoa.id !== id)) setMensagem({ operacao: "busca-lider", texto: "Nenhum líder disponível nesta busca. Confira o nome e se a ficha está ativa e com o Reencontro marcado." });
      else if (!lider && !lista.length) setMensagem({ operacao: "busca-pessoa", texto: "Nenhuma pessoa encontrada." });
    }, lider ? "busca-lider" : "busca-pessoa", true);
  }

  function salvar(lider: boolean) {
    return executar(async signal => {
      if (lider) await definirLiderMinisterial(token, id, liderId, signal);
      else if (etapa === "discipular" || etapa === "enviar") {
        const resultado = await moverNaJornada(token, id, etapa, signal);
        if (!signal.aborted) {
          setPessoas(lista => lista.map(pessoa => pessoa.id === id ? { ...pessoa, etapa: resultado.etapa } : pessoa));
          setEtapa(resultado.etapa ?? "");
        }
      }
      if (signal.aborted) return;
      setMensagem({ operacao: lider ? "salvar-lider" : "salvar-etapa", texto: lider ? "Líder ministerial atualizado." : "Etapa atualizada." });
      onSaved();
    }, lider ? "salvar-lider" : "salvar-etapa");
  }

  return <section className="card card-pad jornada-gestao" aria-label="Gerenciar Jornada">
    <h3>Gerenciar Jornada</h3>
    {indisponivel ? <p role="status">A gestão da Jornada não está disponível nesta versão do servidor.</p> : <>
      <form className="actions" onSubmit={event => {
        event.preventDefault();
        void busca(false, String(new FormData(event.currentTarget).get("q") ?? ""));
      }}>
        <label>Buscar pessoa <input name="q" type="search" maxLength={100} /></label>
        <button className="btn" disabled={ocupado}>Buscar</button>
        {feedback("busca-pessoa")}
      </form>
      {pessoas.length > 0 ? <label>Pessoa <select value={id} onChange={event => { const selecionada = pessoas.find(pessoa => pessoa.id === event.target.value); setId(event.target.value); setLiderId(""); setLideres([]); setMensagem(null); setEtapa(selecionada?.etapa ?? ""); }} disabled={ocupado}>
        <option value="">Selecione</option>
        {pessoas.map(pessoa => <option key={pessoa.id} value={pessoa.id}>{pessoa.nome}{pessoa.etapa ? ` · ${labels[pessoa.etapa] ?? pessoa.etapa}` : ""}</option>)}
      </select></label> : null}
      {id ? <>
        <div className="actions">
          <label>Etapa <select value={etapa} onChange={event => setEtapa(event.target.value)} disabled={ocupado}>
            <option value="">Selecione</option>{pessoaAtual?.etapa && pessoaAtual.etapa !== "discipular" && pessoaAtual.etapa !== "enviar" ? <option value={pessoaAtual.etapa}>{labels[pessoaAtual.etapa] ?? pessoaAtual.etapa}</option> : null}<option value="discipular">Discipular</option><option value="enviar">Enviar</option>
          </select></label>
          <button className="btn btn-primary" type="button" onClick={() => void salvar(false)} disabled={ocupado || (etapa !== "discipular" && etapa !== "enviar") || etapa === pessoaAtual?.etapa}>Salvar etapa</button>
          {feedback("salvar-etapa")}
        </div>
        <form className="actions" onSubmit={event => {
          event.preventDefault();
          void busca(true, String(new FormData(event.currentTarget).get("q") ?? ""));
        }}>
          <label>Buscar líder com Reencontro <input name="q" type="search" maxLength={100} /></label>
          <button className="btn" disabled={ocupado}>Buscar líderes</button>
          {feedback("busca-lider")}
        </form>
        {lideres.some(lider => lider.id !== id) ? <div className="actions">
          <label>Líder ministerial <select value={liderId} onChange={event => setLiderId(event.target.value)} disabled={ocupado}>
            <option value="">Selecione</option>
            {lideres.filter(lider => lider.id !== id).map(lider => <option value={lider.id} key={lider.id}>{lider.nome}</option>)}
          </select></label>
          <button type="button" className="btn btn-primary" disabled={ocupado || !liderId} onClick={() => void salvar(true)}>Salvar líder</button>
          {feedback("salvar-lider")}
        </div> : null}
      </> : null}
      {ocupado ? <p role="status">Aguarde…</p> : null}
    </>}
  </section>;
}
