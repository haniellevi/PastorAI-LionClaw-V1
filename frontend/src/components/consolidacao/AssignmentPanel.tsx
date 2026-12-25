"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { upsertConsolidation } from "@/lib/consolidacao-store";
import { useAuth } from "@/lib/auth-context";
import { SessionExpiredError } from "@/lib/api";
import { ApiError, fetchTeamLookup, type TeamLookupMember } from "@/lib/dashboard-api";
import {
  answerInvitation,
  canConsolidate,
  fetchInvitations,
  inviteConsolidador,
  type AssignmentTrack,
  type ConsolidationInvitationStatus,
} from "@/lib/consolidacao-api";

const labels: Record<ConsolidationInvitationStatus, string> = {
  atribuida: "Aguardando aceite",
  aceita: "Aceito",
  recusada: "Recusado — coordenação",
  expirada: "Expirado — coordenação",
  substituida: "Substituído",
  obsoleta: "Obsoleto — sem promoção",
};

function answerNoticeFor(status: ConsolidationInvitationStatus): string {
  switch (status) {
    case "aceita":
      return "Convite aceito. Você é o responsável efetivo.";
    case "recusada":
      return "Convite recusado. A coordenação foi sinalizada no painel.";
    case "expirada":
      return "O prazo de aceite expirou. A coordenação deve indicar um responsável.";
    case "obsoleta":
      return "Convite encerrado como obsoleto após alteração ou encerramento da consolidação. Nenhuma promoção foi realizada.";
    case "substituida":
      return "Convite substituído por outra indicação mais recente. Nenhuma promoção foi realizada.";
    case "atribuida":
      return "Convite permanece aguardando aceite. Nenhuma promoção foi realizada.";
  }
}

function inviteNoticeFor(status: ConsolidationInvitationStatus): string {
  if (status === "atribuida") {
    return "Convite registrado por 24 horas. O responsável efetivo só muda após o aceite.";
  }
  return answerNoticeFor(status);
}

/** Live state survives reload; deadlines and recipient authority are decided by the server. */
type AssignmentPanelProps = { team?: TeamLookupMember[]; onChanged?: () => void };

export function AssignmentPanel(props: AssignmentPanelProps = {}) {
  const { token, user } = useAuth();
  // Remount private state on identity/session change; an old request cannot populate a new session.
  return <AssignmentPanelContent key={`${token ?? ""}:${user?.appUserId ?? ""}`} {...props} />;
}

function AssignmentPanelContent({ team, onChanged }: AssignmentPanelProps) {
  const { token, user, expireSession } = useAuth();
  const generation = useRef(0);
  const [rows, setRows] = useState<AssignmentTrack[]>([]);
  const [members, setMembers] = useState<TeamLookupMember[]>([]);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const coordinator = canConsolidate(user?.roles ?? []);
  const handleError = useCallback((err: unknown) => {
    if (err instanceof SessionExpiredError) expireSession();
    else setError(err instanceof ApiError ? err.message : "Não foi possível atualizar os convites.");
  }, [expireSession]);
  const load = useCallback(async (after?: string) => {
    if (!token) return;
    const request = ++generation.current;
    setBusy(true);
    setError(null);
    try {
      const result = await fetchInvitations(token, after);
      if (request !== generation.current) return;
      if (!result.available) {
        setUnavailable(true);
        setRows([]);
        setNextCursor(null);
        setNotice(null);
        return;
      }
      setUnavailable(false);
      for (const track of result.items) upsertConsolidation({
        pessoaId: track.pessoaId, consolidacaoId: track.id, responsavelId: track.responsavelId,
        prazoConexao: track.prazoConexao, vinculo: track.prazoConexao ? "visitante" : "celula",
        confirmedStages: track.etapasConfirmadas, concluida: false,
      });
      setRows(current => after ? [...current, ...result.items] : result.items);
      setNextCursor(result.nextCursor);
    } catch (err) {
      if (request === generation.current) {
        setUnavailable(false);
        handleError(err);
      }
    } finally {
      if (request === generation.current) setBusy(false);
    }
  }, [token, handleError]);
  useEffect(() => { void load(); return () => { generation.current += 1; }; }, [load]);
  useEffect(() => {
    let active = true;
    if (token && coordinator && team === undefined) void fetchTeamLookup(token).then(page => {
      if (active) setMembers(page.items.filter(member => member.pessoaId && member.tiposFila.includes("fonovisita")));
    }).catch(err => { if (active) handleError(err); });
    return () => { active = false; };
  }, [token, coordinator, handleError, team]);
  async function act(row: AssignmentTrack, accept?: boolean) {
    if (!token || busy || unavailable) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      if (accept !== undefined && row.convite) {
        const result = await answerInvitation(token, row.convite, accept);
        setNotice(answerNoticeFor(result.status));
      } else {
        const targetId = selected[row.id];
        if (!targetId) return;
        const result = await inviteConsolidador(token, row.id, targetId);
        setNotice(inviteNoticeFor(result.status));
      }
      await load();
      onChanged?.();
    } catch (err) { handleError(err); }
    finally { setBusy(false); }
  }
  const eligibleMembers = (team ?? members).filter(member => member.pessoaId && member.tiposFila.includes("fonovisita"));
  const candidatesFor = (row: AssignmentTrack) => eligibleMembers.filter(member => member.usuarioId !== row.responsavelId && row.tiposNecessarios.every(kind => member.tiposFila.includes(kind)));
  const name = (id: string | null) => id === user?.appUserId ? "Você" : (team ?? members).find(member => member.usuarioId === id)?.nome ?? (id ? "Responsável atual" : "Sem responsável efetivo");
  return <section className="card" aria-label="Aceite da fonovisita">
    <div className="panel-title"><span>Aceite da fonovisita</span><button type="button" className="btn btn-sm" disabled={busy} onClick={() => { setNotice(null); void load(); }}>Atualizar convites</button></div>
    <div className="section-body" style={{ display: "grid", gap: "var(--s3)" }}>
      <p className="people-meta">O convite vale por 24 horas corridas. O prazo da fonovisita continua o mesmo. Recusa ou expiração volta à coordenação.</p>
      {error ? <p role="alert">{error}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {busy && rows.length === 0 ? <p role="status">Carregando convites…</p> : null}
      {unavailable && !busy && !error ? <p role="status">Aceite de fonovisita ainda não disponível nesta versão do servidor.</p> : null}
      {!unavailable && !busy && !error && rows.length === 0 ? <p>{nextCursor ? "Há mais registros. Carregue a próxima página." : "Nenhuma consolidação disponível para aceite."}</p> : null}
    </div>
    {!unavailable ? <div className="queue">{rows.map(row => <div className="qitem" key={row.id}>
      <div className="qbody">
        <strong>{row.pessoaNome}</strong>
        <p>{name(row.responsavelId)}</p>
        {row.convite ? <p>{labels[row.convite.status] ?? row.convite.status} · Candidato: {name(row.convite.responsavelId)} · Prazo de aceite: {new Date(row.convite.prazoAceite).toLocaleString("pt-BR")}</p> : <p>Sem convite novo · atribuição anterior preservada</p>}
        {row.convite?.status === "atribuida" && row.convite.responsavelId === user?.appUserId ? <div className="actions">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void act(row, true)}>Aceitar fonovisita de {row.pessoaNome}</button>
          <button type="button" className="btn" disabled={busy} onClick={() => void act(row, false)}>Recusar convite</button>
        </div> : null}
        {coordinator && candidatesFor(row).length > 0 ? <div className="actions">
          <label>Convidar responsável para {row.pessoaNome}<select value={selected[row.id] ?? ""} disabled={busy} onChange={event => setSelected(current => ({ ...current, [row.id]: event.target.value }))}>
            <option value="">Selecione uma pessoa da equipe</option>
            {candidatesFor(row).map(member => <option key={member.usuarioId} value={member.usuarioId}>{member.nome}</option>)}
          </select></label>
          <button type="button" className="btn btn-sm" disabled={busy || !candidatesFor(row).some(member => member.usuarioId === selected[row.id])} onClick={() => void act(row)}>Registrar convite no painel</button>
        </div> : null}
      </div>
    </div>)}</div> : null}
    {!unavailable && nextCursor ? <div className="section-body"><button type="button" className="btn" disabled={busy} onClick={() => void load(nextCursor)}>Carregar mais convites</button></div> : null}
  </section>;
}
