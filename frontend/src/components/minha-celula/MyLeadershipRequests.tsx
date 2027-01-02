"use client";

import { useCallback, useState } from "react";
import { StatusPill } from "@/components/dashboard/StatusPill";
import { useAuth } from "@/lib/auth-context";
import { requestStatusMeta, requestTypeLabel } from "@/lib/cell-request-view";
import { useLeadershipRead } from "@/lib/use-leadership-read";
import { Icon } from "@/lib/icons";
import { isLeadershipNomination, meusPedidosLideranca } from "@/lib/pedidos-lideranca-api";
import { formatPublishedAt } from "./format";

export function MyLeadershipRequests({ token, reloadToken = 0, hideEmpty = false }: {
  token: string;
  reloadToken?: number;
  hideEmpty?: boolean;
}) {
  const { user, expireSession } = useAuth();
  if (!user) return null;
  const sessionKey = JSON.stringify([token, user.churchId, user.appUserId, user.roles]);
  return <History key={sessionKey} {...{ token, reloadToken, hideEmpty, expireSession }} />;
}

function History({ token, reloadToken, hideEmpty, expireSession }: {
  token: string;
  reloadToken: number;
  hideEmpty: boolean;
  expireSession: () => void;
}) {
  const [navigation, setNavigation] = useState({ reloadToken, page: 1, attempt: 0 });
  const page = navigation.reloadToken === reloadToken ? navigation.page : 1;
  const read = useCallback((signal: AbortSignal) =>
    meusPedidosLideranca(token, page, 20, signal), [token, page]);
  const data = useLeadershipRead(read, expireSession, reloadToken, navigation.attempt);
  const items = data?.items ?? [];
  const shownPage = data?.page ?? 1;
  const hasNext = data != null && shownPage * data.pageSize < data.total;
  const hasPrevious = shownPage > 1;
  if (!data || (hideEmpty && !items.length && !hasPrevious && !hasNext)) return null;

  function goTo(next: number) {
    setNavigation(current => ({ reloadToken, page: next, attempt: current.attempt + 1 }));
  }

  return <section className="card" aria-label="Meus pedidos de liderança">
    <div className="panel-title"><Icon name="document" /> Meus pedidos de liderança</div>
    {items.map(item => {
      const meta = requestStatusMeta(item.situacao);
      return <article className="req-item" key={item.id}>
        <div className="req-head notice-head">
          <span className="notice-title">{requestTypeLabel(isLeadershipNomination(item) ? "nomear_lider" : "abrir_celula")}</span>
          <StatusPill tone={meta.tone}>{meta.label}</StatusPill>
        </div>
        <p className="notice-body"><strong>{item.nome ?? (item.celula_nome?.trim() || "Célula indisponível")}</strong></p>
        <p className="notice-body">Candidato à liderança: {item.candidato?.trim() || "Ficha indisponível"}</p>
        {item.bairro ? <p className="notice-body">Bairro: {item.bairro}</p> : null}
        {item.cobertura ? <p className="notice-body">Cobertura espiritual: {item.cobertura}</p> : null}
        <p className="notice-time">Enviado em {formatPublishedAt(item.criada_em)}</p>
        {item.decidida_em ? <p className="notice-time">Decidido em {formatPublishedAt(item.decidida_em)}</p> : null}
        {item.motivo_recusa ? <p className="notice-body" style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
          <strong>Motivo da Central:</strong> {item.motivo_recusa}
        </p> : null}
      </article>;
    })}
    {!items.length && data ? <p className="section-body">Nenhum pedido de liderança nesta página.</p> : null}
    <div className="section-body chip-actions">
      {hasPrevious ? <button type="button" className="btn btn-sm"
        onClick={() => goTo(shownPage - 1)}>Página anterior</button> : null}
      {hasNext ? <button type="button" className="btn btn-sm"
        onClick={() => goTo(shownPage + 1)}>Próxima página</button> : null}
      <button type="button" className="btn btn-sm"
        onClick={() => goTo(page)}>Atualizar histórico</button>
    </div>
  </section>;
}
