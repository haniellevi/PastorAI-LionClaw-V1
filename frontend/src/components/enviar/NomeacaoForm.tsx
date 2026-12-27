"use client";

import { useCallback, useState } from "react";
import { PaginatedLookup } from "../lookups/PaginatedLookup";
import { DsButton } from "../ds/Button";
import { fetchContactLookupPage, type ContactLookup } from "@/lib/lookup-api";
import { resubmitRequest, type CellRequest } from "@/lib/cell-requests-api";
import { ApiError } from "@/lib/dashboard-api";
import { SessionExpiredError } from "@/lib/api";
import { PedidosLideranca } from "./PedidosLideranca";
import { useAuth } from "@/lib/auth-context";

/** A solicitação nunca aplica a liderança; a Central decide pela web. */
export function NomeacaoForm({ token, cellId, request, onCreated }: {
  token: string; cellId?: string; request?: CellRequest; onCreated?: () => void;
}) {
  const { expireSession } = useAuth();
  if (request) return <AjusteNomeacao token={token} request={request} onCreated={onCreated} />;
  return <PedidosLideranca token={token} nomeacao cellId={cellId} onExpired={expireSession} onCreated={onCreated} />;
}

function AjusteNomeacao({ token, request, onCreated }: {
  token: string; request: CellRequest; onCreated?: () => void;
}) {
  const { expireSession } = useAuth();
  const [candidate, setCandidate] = useState<ContactLookup | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const loadPeople = useCallback((q: string, page: number, signal: AbortSignal) =>
    fetchContactLookupPage(token, { q, page, pageSize: 25, signal }), [token]);
  const target = request.celula_id;
  return <form aria-label="Solicitar nomeação de líder" onSubmit={async e => {
    e.preventDefault();
    if (!target || !candidate || busy) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const payload = { novo_lider_id: candidate.id };
      await resubmitRequest(token, request.id, payload);
      setMessage("Solicitação enviada para aprovação pela Central.");
      setCandidate(null); onCreated?.();
    } catch (err) {
      if (err instanceof SessionExpiredError) expireSession();
      else setError(err instanceof ApiError ? err.message : "Não foi possível enviar. Tente novamente.");
    } finally { setBusy(false); }
  }}>
    <h3>Ajustar nomeação</h3>
    <p>A Central aprova a versão apresentada e executa a nomeação imediatamente após confirmação. Autor e candidato não podem decidir.</p>
    <PaginatedLookup label="Candidato à liderança" inputId={`nomeacao-candidato-${request.id}`} loadPage={loadPeople}
      selected={candidate} onSelect={setCandidate} getLabel={p => p.nome} onSessionExpired={expireSession} />
    <p>Aptidão vigente, acesso e conflitos serão revalidados na aprovação.</p>
    {error ? <p role="alert">{error}</p> : null}
    {message ? <p role="status">{message}</p> : null}
    <DsButton type="submit" disabled={!target || !candidate || busy} loading={busy}>Reenviar nomeação</DsButton>
  </form>;
}
