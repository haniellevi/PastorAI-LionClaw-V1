"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, authedFetch, readDetail } from "@/lib/dashboard-api";
import { SessionExpiredError } from "@/lib/api";
import { fetchCellLookupPage, fetchContactLookupPage, type CellLookup, type ContactLookup } from "@/lib/lookup-api";
import { PaginatedLookup } from "../lookups/PaginatedLookup";

const rota = "/enviar/pedidos-lideranca";

interface Capacidade {
  solicitar: boolean;
  aprovar: boolean;
}

interface Pendente {
  id: string;
  candidato: string;
  celula_id: string | null;
  celula_nome: string | null;
  nome: string | null;
  bairro: string | null;
  cobertura: string | null;
}

async function pedido<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const response = await authedFetch(token, rota + path, { ...init, cache: "no-store" });
  if (!response.ok) {
    throw new ApiError(response.status, await readDetail(response) ?? "Não foi possível concluir o pedido.");
  }
  return response.json() as Promise<T>;
}

type Props = {
  token: string;
  onExpired: () => void;
  abertura?: boolean;
  nomeacao?: boolean;
  central?: boolean;
  cellId?: string;
  revisaoCapacidade?: number;
  onCreated?: () => void;
  onDisponivel?: (disponivel: boolean) => void;
};

export function PedidosLideranca(props: Props) {
  return <SessaoPedidos key={JSON.stringify([props.token, props.central, props.abertura, props.nomeacao,
    props.cellId, props.revisaoCapacidade])} {...props} />;
}

function SessaoPedidos({ token, onExpired, abertura, nomeacao, central, cellId, onCreated, onDisponivel }: Props) {
  const [capacidade, setCapacidade] = useState<Capacidade | null>(null);
  const [pendentes, setPendentes] = useState<Pendente[]>([]);
  const [candidato, setCandidato] = useState<ContactLookup | null>(null);
  const [celula, setCelula] = useState<CellLookup | null>(null);
  const alvo = cellId ?? celula?.id;
  const [tipo, setTipo] = useState(abertura ? "abertura" : "nomeacao");
  const [erro, setErro] = useState("");
  const [aviso, setAviso] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const operacao = useRef<{ corpo: string; id: string } | null>(null);
  const falha = useCallback((error: unknown) => {
    if (error instanceof SessionExpiredError) onExpired();
    else if (error instanceof ApiError && (error.status === 404 || error.status === 503)) {
      setCapacidade(null);
      onDisponivel?.(false);
    }
    else setErro(error instanceof ApiError ? error.message : "Não foi possível concluir o pedido.");
  }, [onExpired, onDisponivel]);
  const pessoas = useCallback((q: string, page: number, signal: AbortSignal) =>
    fetchContactLookupPage(token, { q, page, pageSize: 25, signal }), [token]);
  const celulas = useCallback((q: string, page: number, signal: AbortSignal) =>
    fetchCellLookupPage(token, { q, page, pageSize: 25, signal }), [token]);

  useEffect(() => {
    if (!central && !abertura && !nomeacao) return;
    const controller = new AbortController();
    const init = { signal: controller.signal };
    void (async () => {
      try {
        const acesso = await pedido<Capacidade>(token, "/capacidade", init);
        if (central && acesso.aprovar === true) {
          const lista = await pedido<Pendente[]>(token, "", init);
          if (!controller.signal.aborted) setPendentes(lista);
        }
        if (!controller.signal.aborted) {
          setCapacidade(acesso);
          onDisponivel?.(acesso.solicitar === true);
        }
      } catch (error) {
        if (!controller.signal.aborted && error instanceof SessionExpiredError) onExpired();
      }
    })();
    return () => { controller.abort(); onDisponivel?.(false); };
  }, [token, central, abertura, nomeacao, onExpired, onDisponivel]);

  if (central ? capacidade?.aprovar !== true : capacidade?.solicitar !== true) return null;
  if (central) return <section className="card card-pad" aria-label="Pedidos de liderança">
    <h3>Pedidos de liderança</h3>
    {!pendentes.some(item => item.celula_id ? nomeacao : abertura) && <p>Sem pedidos pendentes.</p>}
    {pendentes.filter(item => item.celula_id ? nomeacao : abertura).map(item => <article key={item.id}>
      <h4>{item.nome ?? item.celula_nome ?? "Célula indisponível"}</h4>
      {item.bairro && <p>Bairro {item.bairro}</p>}
      {item.cobertura && <p>Cobertura espiritual {item.cobertura}</p>}
      <p>Candidato à liderança {item.candidato}</p>
      <button type="button" className="btn" disabled={ocupado} onClick={async () => {
        setOcupado(true); setErro(""); setAviso("");
        try {
          await pedido(token, `/${item.id}/aprovar`, { method: "POST" });
          setPendentes(items => items.filter(pendente => pendente.id !== item.id));
          setAviso("Pedido aprovado. A liderança foi registrada.");
        } catch (error) { falha(error); }
        finally { setOcupado(false); }
      }}>Aprovar {item.nome ? "abertura" : "nomeação"}</button>
    </article>)}
    {erro && <p role="alert">{erro}</p>}
    {aviso && <p role="status">{aviso}</p>}
  </section>;

  return <form aria-label="Solicitar liderança de célula" onSubmit={async event => {
    event.preventDefault();
    if (!candidato || ocupado || (tipo === "nomeacao" && !alvo)) return;
    const form = event.currentTarget;
    const dados = new FormData(form);
    const proposta = tipo === "abertura" ? {
      nome: String(dados.get("nome")).trim(),
      bairro: String(dados.get("bairro")).trim(),
      cobertura: String(dados.get("cobertura")).trim(),
    } : { celula_id: alvo };
    const corpo = JSON.stringify({ pessoa_id: candidato.id, ...proposta });
    if (operacao.current?.corpo !== corpo) operacao.current = { corpo, id: crypto.randomUUID() };
    setOcupado(true); setErro(""); setAviso("");
    try {
      await pedido(token, "", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pessoa_id: candidato.id, ...proposta, id: operacao.current.id }),
      });
      setAviso("Pedido enviado para a Central.");
      setCandidato(null); setCelula(null); form.reset();
      operacao.current = null;
      onCreated?.();
    } catch (error) { falha(error); }
    finally { setOcupado(false); }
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
    <p>A Central confere a ficha e o registro de Reencontro ao aprovar.</p>
    {erro && <p role="alert">{erro}</p>}
    {aviso && <p role="status">{aviso}</p>}
    <button type="submit" className="btn" disabled={ocupado || !candidato || (tipo === "nomeacao" && !alvo)}>
      Enviar para aprovação
    </button>
  </form>;
}
