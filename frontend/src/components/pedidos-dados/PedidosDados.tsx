"use client";

import { useEffect, useState, type FormEvent } from "react";

import { DataRequestAccessLost, dataRequests, type Kind, type Receipt, type State } from "./client";
import "./pedidos-dados.css";

const kinds: Record<Kind, string> = {
  ver: "Ver meus dados", corrigir: "Corrigir meus dados", apagar: "Pedir remoção dos meus dados",
};
const states: Record<State, string> = {
  recebido: "Recebido", em_analise: "Em análise", concluido: "Concluído", recusado: "Recusado",
};

interface Props {
  base: string;
  token: string;
  /** Identidade da sessão e igreja atuais, fornecidas pelo shell. */
  sessionScope: string;
  admin?: boolean;
  entry?: boolean;
}

export function PedidosDados(props: Props) {
  if (!props.token || !props.sessionScope) return null;
  return <SessionRequests key={JSON.stringify([props.base, props.sessionScope, props.token, props.admin, props.entry])} {...props} />;
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeZone: "America/Sao_Paulo" }).format(new Date(value));
}

function ReceiptFields({ receipt }: { receipt: Receipt }) {
  return (
    <dl>
      <div><dt>Protocolo</dt><dd className="dados-protocolo">{receipt.protocolo}</dd></div>
      <div><dt>Tipo</dt><dd>{kinds[receipt.tipo]}</dd></div>
      <div><dt>Estado</dt><dd>{states[receipt.estado]}</dd></div>
      <div><dt>Registro</dt><dd>{formatDate(receipt.registrado_em)}</dd></div>
      <div><dt>Atualização</dt><dd>{formatDate(receipt.atualizado_em)}</dd></div>
    </dl>
  );
}

function SessionRequests({ base, token, admin, entry }: Props) {
  const [opened, setOpened] = useState(!entry);
  const [api, setApi] = useState<ReturnType<typeof dataRequests> | null>(null);
  const [kind, setKind] = useState<Kind>("ver");
  const [protocol, setProtocol] = useState("");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [rows, setRows] = useState<Receipt[]>([]);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const client = dataRequests(base, token, controller.signal);
    void client.capability().then(async (capability) => {
      if (!capability.disponivel || !(admin ? capability.admin : capability.titular)) return;
      const initial = admin && !entry ? await client.list(0) : [];
      if (!controller.signal.aborted) {
        setRows(initial);
        setApi(client);
      }
    }).catch(() => { /* Servidor anterior ou capacidade indisponível. */ });
    return () => controller.abort();
  }, [base, token, admin, entry]);

  if (!api) return null;
  const client = api;
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (failure) {
      if (failure instanceof DataRequestAccessLost) {
        setApi(null);
        setRows([]);
        setReceipt(null);
        setProtocol("");
      } else {
        setError("Não foi possível acessar o pedido. Confira sua sessão e tente novamente.");
      }
    }
    finally { setBusy(false); }
  }
  if (!opened) {
    return (
      <div className="dados-pedidos">
        <button disabled={busy} onClick={() => void run(async () => {
          if (admin) setRows(await client.list(0));
          setOffset(0);
          setOpened(true);
        })}>
          {admin ? "Pedidos sobre dados pessoais" : "Meus dados pessoais"}
        </button>
        {error && <p role="alert">{error}</p>}
      </div>
    );
  }

  function submit(event: FormEvent, lookup: boolean) {
    event.preventDefault();
    setReceipt(null);
    void run(async () => setReceipt(lookup ? await client.lookup(protocol.trim()) : await client.create(kind)));
  }

  return (
    <section className="dados-pedidos" aria-label="Pedidos sobre dados pessoais">
      {entry && <button disabled={busy} onClick={() => {
        setOpened(false);
        setRows([]);
        setReceipt(null);
        setProtocol("");
        setError("");
      }}>Fechar pedidos</button>}
      <h1>{admin ? "Pedidos sobre dados pessoais" : "Meus dados pessoais"}</h1>
      <p>{admin ? "Alterar o estado registra o andamento do pedido." : "Registre um pedido e guarde o protocolo para acompanhá-lo. O registro não altera seus dados."}</p>
      {error && <p role="alert">{error}</p>}
      {admin ? (
        <>
          {rows.length === 0 && <p>Nenhum pedido nesta página.</p>}
          <ul className="dados-lista">
            {rows.map((row) => (
              <li key={row.protocolo}>
                <h2>{row.nome || "Ficha indisponível"}</h2>
                <ReceiptFields receipt={row} />
                <label>
                  Alterar estado
                  <select disabled={busy} value={row.estado} onChange={(event) => {
                    const state = event.target.value as State;
                    void run(async () => {
                      const updated = await client.update(row.protocolo, state);
                      setRows((current) => current.map((item) => item.protocolo === updated.protocolo ? { ...item, ...updated } : item));
                    });
                  }}>
                    {Object.entries(states).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </label>
              </li>
            ))}
          </ul>
          <nav aria-label="Páginas dos pedidos">
            <button disabled={busy || offset === 0} onClick={() => void go(offset - 50)}>Anterior</button>
            <button disabled={busy || rows.length < 50} onClick={() => void go(offset + 50)}>Próxima</button>
          </nav>
        </>
      ) : (
        <>
          <form onSubmit={(event) => submit(event, false)}>
            <label>Tipo de pedido
              <select value={kind} onChange={(event) => setKind(event.target.value as Kind)}>
                {Object.entries(kinds).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <button disabled={busy}>Registrar pedido</button>
          </form>
          <form onSubmit={(event) => submit(event, true)}>
            <label>Protocolo
              <input value={protocol} onChange={(event) => setProtocol(event.target.value)} required autoComplete="off" />
            </label>
            <button disabled={busy}>Acompanhar pedido</button>
          </form>
          {receipt && <div aria-live="polite"><ReceiptFields receipt={receipt} /></div>}
        </>
      )}
    </section>
  );

  async function go(next: number) {
    await run(async () => {
      setRows(await client.list(next));
      setOffset(next);
    });
  }
}
