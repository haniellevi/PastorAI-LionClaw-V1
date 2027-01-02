"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { ApiError } from "@/lib/dashboard-api";
import { SessionExpiredError } from "@/lib/api";
import { fetchCellLookupPage, fetchContactLookupPage, type CellLookup, type ContactLookup } from "@/lib/lookup-api";
import { PaginatedLookup } from "../lookups/PaginatedLookup";

import { capacidadeLideranca, PEDIDOS_INDISPONIVEIS, pedidoLideranca } from "@/lib/pedidos-lideranca-api";
import { useLeadershipRead } from "@/lib/use-leadership-read";
import { FilaPedidosLideranca } from "./FilaPedidosLideranca";

type Props = {
  token: string;
  onExpired: () => void;
  abertura?: boolean;
  nomeacao?: boolean;
  central?: boolean;
  cellId?: string;
  contexto?: string;
  revisaoCapacidade?: number;
  onCreated?: () => void;
  onDisponivel?: (disponivel: boolean) => void;
};

export function PedidosLideranca(props: Props) {
  const key = JSON.stringify([props.token, props.contexto, props.central, props.abertura,
    props.nomeacao, props.cellId]);
  if (!props.abertura && !props.nomeacao) return null;
  return <AcessoPedidos key={key} {...props} />;
}

function AcessoPedidos(props: Props) {
  const { token, central, onExpired, onDisponivel, revisaoCapacidade } = props;
  // Um POST sem resposta conclusiva mantém o UUID ao ocultar ou revisar o formulário.
  const pendentes = useRef(new Map<string, string>());
  const read = useCallback((signal: AbortSignal) =>
    capacidadeLideranca(token, central ? "aprovar" : "solicitar", signal), [token, central]);
  const disponivel = useLeadershipRead(read, onExpired, revisaoCapacidade) === true;
  useLayoutEffect(() => {
    onDisponivel?.(disponivel);
    return () => onDisponivel?.(false);
  }, [disponivel, onDisponivel]);
  if (!disponivel) return null;
  return central ? <FilaPedidosLideranca {...props} /> : <SessaoPedidos {...props} pendentes={pendentes.current} />;
}

function SessaoPedidos({ token, onExpired, abertura, nomeacao, cellId, onCreated, onDisponivel, pendentes }: Props & { pendentes: Map<string, string> }) {
  const [disponivel, setDisponivel] = useState(true);
  const sessao = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    sessao.current = controller;
    return () => controller.abort();
  }, []);
  const [candidato, setCandidato] = useState<ContactLookup | null>(null);
  const [celula, setCelula] = useState<CellLookup | null>(null);
  const alvo = cellId ?? celula?.id;
  const [tipo, setTipo] = useState(abertura ? "abertura" : "nomeacao");
  const [erro, setErro] = useState("");
  const [aviso, setAviso] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const falha = useCallback((error: unknown) => {
    if (error instanceof SessionExpiredError) onExpired();
    else if (error instanceof ApiError && (error.status === 403 || error.message === PEDIDOS_INDISPONIVEIS)) {
      setDisponivel(false);
      onDisponivel?.(false);
    }
    else setErro(error instanceof ApiError ? error.message : "Não foi possível concluir o pedido.");
  }, [onExpired, onDisponivel]);
  const pessoas = useCallback((q: string, page: number, signal: AbortSignal) =>
    fetchContactLookupPage(token, { q, page, pageSize: 25, signal }), [token]);
  const celulas = useCallback((q: string, page: number, signal: AbortSignal) =>
    fetchCellLookupPage(token, { q, page, pageSize: 25, signal }), [token]);

  if (!disponivel) return null;

  return <form aria-label="Solicitar liderança de célula" onSubmit={async event => {
    event.preventDefault();
    const signal = sessao.current?.signal;
    if (!signal || signal.aborted || !candidato || ocupado || (tipo === "nomeacao" && !alvo)) return;
    const form = event.currentTarget;
    const dados = new FormData(form);
    const proposta = tipo === "abertura" ? {
      nome: String(dados.get("nome")).trim(),
      bairro: String(dados.get("bairro")).trim(),
      cobertura: String(dados.get("cobertura")).trim(),
    } : { celula_id: alvo };
    const corpo = JSON.stringify({ pessoa_id: candidato.id, ...proposta });
    const id = pendentes.get(corpo) ?? crypto.randomUUID();
    pendentes.set(corpo, id);
    setOcupado(true); setErro(""); setAviso("");
    try {
      await pedidoLideranca(token, "", {
        signal, method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pessoa_id: candidato.id, ...proposta, id }),
      });
      if (signal.aborted) return;
      setAviso("Pedido enviado para a Central.");
      setCandidato(null); setCelula(null); form.reset();
      pendentes.delete(corpo);
      onCreated?.();
    } catch (error) { if (!signal.aborted) falha(error); }
    finally { if (!signal.aborted) setOcupado(false); }
  }}>
    <h3>Solicitar liderança de célula</h3>
    {abertura && nomeacao && <label>Tipo de pedido<select value={tipo} onChange={event => setTipo(event.target.value)}>
      <option value="abertura">Abrir célula</option><option value="nomeacao">Nomear líder</option>
    </select></label>}
    {tipo === "abertura" ? <>
      <label>Nome da célula<input name="nome" required maxLength={200} /></label>
      <label>Bairro<input name="bairro" required maxLength={200} /></label>
      <label>Cobertura espiritual<input name="cobertura" required maxLength={200} /></label>
    </> : !cellId && <PaginatedLookup label="Célula" inputId="pedido-lideranca-celula" loadPage={celulas}
      selected={celula} onSelect={setCelula} getLabel={item => item.nome} onSessionExpired={onExpired} />}
    <PaginatedLookup label="Candidato à liderança" inputId="pedido-lideranca-pessoa" loadPage={pessoas}
      selected={candidato} onSelect={setCandidato} getLabel={item => item.nome} onSessionExpired={onExpired} />
    <p>Para aprovar, a Central confere se a pessoa tem acesso ativo ao painel e o Reencontro registrado.</p>
    {erro && <p role="alert">{erro}</p>}
    {aviso && <p role="status">{aviso}</p>}
    <button type="submit" className="btn" disabled={ocupado || !candidato || (tipo === "nomeacao" && !alvo)}>
      Enviar para aprovação
    </button>
  </form>;
}
