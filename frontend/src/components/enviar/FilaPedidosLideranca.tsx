"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { DsButton } from "@/components/ds/Button";
import { DsField } from "@/components/ds/Field";
import { SessionExpiredError } from "@/lib/api";
import { ApiError } from "@/lib/dashboard-api";
import {
  isLeadershipNomination, PEDIDOS_INDISPONIVEIS, pedidoLideranca, type PedidoLiderancaPendente,
} from "@/lib/pedidos-lideranca-api";

type Decision = { id: string; action: "aprovar" | "recusar" };

const AVISO_SAIDA_DOS_MEMBROS = "Se a pessoa for membro de uma célula, ela sairá da lista de membros ao assumir a liderança.";

export function FilaPedidosLideranca({ token, onExpired, abertura, nomeacao }: {
  token: string;
  onExpired: () => void;
  abertura?: boolean;
  nomeacao?: boolean;
}) {
  const session = useRef<AbortController | null>(null);
  const confirmation = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(false);
  const [canReject, setCanReject] = useState<boolean | null>(null);
  const [items, setItems] = useState<PedidoLiderancaPendente[] | null>(null);
  const [decision, setDecision] = useState<Decision | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [queueError, setQueueError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState<"queue" | "recusal" | null>("queue");
  const [saving, setSaving] = useState(false);

  const handleUnavailable = useCallback((failure: unknown) => {
    const expired = failure instanceof SessionExpiredError;
    const unavailable = failure instanceof ApiError && failure.message === PEDIDOS_INDISPONIVEIS;
    if (!expired && !unavailable) return false;
    setAvailable(false);
    setCanReject(null);
    setItems(null);
    setDecision(null);
    if (expired) onExpired();
    return true;
  }, [onExpired]);

  const loadPending = useCallback(async (signal: AbortSignal) => {
    setQueueError("");
    try {
      const pending = await pedidoLideranca<PedidoLiderancaPendente[]>(token, "", { signal });
      if (signal.aborted) return false;
      setItems(pending);
      setDecision(current => pending.some(item => item.id === current?.id) ? current : null);
      return true;
    } catch (failure) {
      if (signal.aborted || handleUnavailable(failure)) return false;
      if (failure instanceof ApiError && failure.status === 403) {
        setItems(null);
        setDecision(null);
      }
      setQueueError("Não foi possível atualizar a fila de liderança.");
      return false;
    }
  }, [token, handleUnavailable]);

  const load = useCallback(async (signal: AbortSignal) => {
    setLoading("queue");
    setCanReject(null);
    setQueueError("");
    try {
      if (!await loadPending(signal)) {
        if (!signal.aborted) setAvailable(false);
        return;
      }
      setAvailable(true);
      setLoading("recusal");
      // Histórico e recusa chegaram na mesma versão. A aprovação já foi
      // autorizada pela capacidade e pela leitura da fila.
      try {
        await pedidoLideranca<unknown>(token, "/meus?page=1&pageSize=1", { signal });
        if (!signal.aborted) setCanReject(true);
      } catch (failure) {
        if (signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 404 && failure.message !== PEDIDOS_INDISPONIVEIS) {
          setCanReject(false);
        } else {
          setCanReject(null);
          if (!handleUnavailable(failure)) setQueueError("Não foi possível verificar a recusa de pedidos.");
        }
      }
    } catch (failure) {
      if (signal.aborted || handleUnavailable(failure)) return;
      setAvailable(false);
      setItems(null);
      setDecision(null);
      if (!(failure instanceof ApiError) || ![403, 404, 503].includes(failure.status)) {
        setQueueError("Não foi possível verificar o acesso aos pedidos de liderança.");
      }
    } finally {
      if (!signal.aborted) setLoading(null);
    }
  }, [token, loadPending, handleUnavailable]);

  useLayoutEffect(() => {
    const controller = new AbortController();
    session.current = controller;
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (decision) confirmation.current?.focus();
  }, [decision]);

  async function decide(current: Decision) {
    const signal = session.current?.signal;
    if (!signal || signal.aborted || !available || saving || loading === "queue") return;
    const rejecting = current.action === "recusar";
    const motivo = reason.trim();
    if (rejecting && (!canReject || !motivo || motivo.length > 2000)) return;

    setSaving(true);
    setError("");
    setNotice("");
    try {
      await pedidoLideranca(token, `/${encodeURIComponent(current.id)}/${current.action}`, {
        signal,
        method: "POST",
        ...(rejecting ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ motivo }) } : {}),
      });
      if (signal.aborted) return;
      setItems(pending => pending?.filter(item => item.id !== current.id) ?? null);
      setDecision(null);
      setReason("");
      setNotice(rejecting ? "Pedido recusado. O motivo está disponível para quem pediu." : "Pedido aprovado. A liderança foi registrada.");
      await loadPending(signal);
    } catch (failure) {
      if (signal.aborted) return;
      if (handleUnavailable(failure)) {
        if (failure instanceof ApiError) setError(PEDIDOS_INDISPONIVEIS);
        return;
      }
      if (rejecting && failure instanceof ApiError && failure.status === 404 && failure.message === "Not Found") {
        setError("A recusa de pedidos está indisponível no momento.");
        setCanReject(false);
        setDecision(null);
        return;
      }
      setError(failure instanceof ApiError ? failure.message.replace(/^liderId:\s*/i, "") : "Não foi possível concluir a decisão.");
      if (failure instanceof ApiError && failure.status === 409) await loadPending(signal);
    } finally {
      if (!signal.aborted) setSaving(false);
    }
  }

  const pending = items?.filter(item => isLeadershipNomination(item) ? nomeacao : abertura);
  const busy = loading === "queue" || saving;
  if (!available && !queueError) {
    if (error) return <p role="alert">{error}</p>;
    return notice ? <p role="status">{notice}</p> : null;
  }

  return <section className="card card-pad" aria-label="Pedidos de liderança" aria-busy={busy}>
    <h3>Pedidos de liderança</h3>
    {queueError && <p role="alert">{queueError}</p>}
    {!decision && error ? <p role="alert">{error}</p> : null}
    {notice && <p role="status">{notice}</p>}
    {loading === "queue" && !items ? <p role="status">Carregando pedidos de liderança…</p> : null}
    {pending?.length === 0 ? <p>Sem pedidos pendentes.</p> : null}
    {pending?.map(item => {
      const active = decision?.id === item.id ? decision : null;
      const replacing = isLeadershipNomination(item);
      return <article className="req-item" key={item.id}>
        <h4>{item.nome ?? (item.celula_nome?.trim() || "Célula indisponível")}</h4>
        <p className="notice-time">{replacing ? "Nomeação de líder" : "Abertura de célula"}</p>
        {item.bairro ? <p className="notice-body">Bairro: {item.bairro}</p> : null}
        {item.cobertura ? <p className="notice-body">Cobertura espiritual: {item.cobertura}</p> : null}
        <p className="notice-body">Candidato à liderança: {item.candidato?.trim() || "Ficha indisponível"}</p>
        {active && (active.action === "aprovar" || canReject) ? <div ref={confirmation} tabIndex={-1} role="group" aria-label="Revisar decisão">
          {active.action === "aprovar" ? <>
            <p className="notice-body">{replacing
              ? "Ao aprovar, você troca imediatamente a liderança desta célula."
              : "Ao aprovar, você cria a célula e nomeia a pessoa imediatamente."}</p>
            <p className="notice-body">A pessoa precisa ter um acesso ativo ao painel e o Reencontro registrado.</p>
            {canReject === true ? <p className="notice-body">{AVISO_SAIDA_DOS_MEMBROS}</p> : null}
            {canReject === null ? <p className="notice-body">A aprovação pode retirar a pessoa da lista de membros da célula.</p> : null}
          </> : <DsField label="Motivo da recusa (obrigatório)" as="textarea" required rows={3} maxLength={2000}
            value={reason} onChange={event => setReason(event.target.value)} disabled={busy} />}
          {error && <p role="alert">{error}</p>}
          <div className="chip-actions">
            <DsButton variant={active.action === "recusar" ? "danger" : "primary"}
              disabled={busy || !available || (active.action === "recusar" && (canReject !== true || !reason.trim()))}
              onClick={() => void decide(active)}>
              {active.action === "recusar" ? "Confirmar recusa" : "Confirmar aprovação"}
            </DsButton>
            <DsButton variant="tertiary" disabled={busy} onClick={() => { setDecision(null); setReason(""); setError(""); }}>Voltar</DsButton>
          </div>
        </div> : <div className="chip-actions">
          <DsButton variant="primary" disabled={busy || !available}
            onClick={() => { setDecision({ id: item.id, action: "aprovar" }); setReason(""); setError(""); setNotice(""); }}>
            Aprovar {replacing ? "nomeação" : "abertura"}
          </DsButton>
          {canReject ? <DsButton variant="secondary" disabled={busy || !available}
            onClick={() => { setDecision({ id: item.id, action: "recusar" }); setReason(""); setError(""); setNotice(""); }}>
            Recusar
          </DsButton> : null}
        </div>}
      </article>;
    })}
    <button type="button" className="btn btn-sm" disabled={busy || loading === "recusal"} onClick={() => {
      const signal = session.current?.signal;
      if (signal) void load(signal);
    }}>Atualizar fila</button>
  </section>;
}
