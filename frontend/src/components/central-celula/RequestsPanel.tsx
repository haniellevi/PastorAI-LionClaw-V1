"use client";

/**
 * US-17 — Fila de solicitações da Central. Lista as solicitações `aguardando` em
 * master-detail: no desktop, lista à esquerda e detalhe/decisão à direita; no
 * mobile, empilhado (mesmo código-base, `.central-md`). Selecionar abre o
 * RequestDecisionPanel (US-15). Após decidir, o item sai da fila e o painel
 * recarrega. Estados: loading (skeleton) · empty · erro (retry).
 * Abaixo vêm as devolvidas ao líder: elas continuam abertas e barram um pedido
 * novo do mesmo tipo, inclusive de um líder que chegou depois e não as vê.
 */
import { useCallback, useEffect, useState } from "react";

import { DsBanner } from "@/components/ds/Banner";
import { DsButton } from "@/components/ds/Button";
import { DsEmptyState } from "@/components/ds/EmptyState";
import { Icon } from "@/lib/icons";
import { ApiError } from "@/lib/dashboard-api";
import { citedPeople, requestTypeLabel } from "@/lib/cell-request-view";
import { getRequest, listRequests, type CellRequest } from "@/lib/cell-requests-api";
import { formatPublishedAt } from "@/components/minha-celula/format";
import { RequestDecisionPanel, RequestStatusPill } from "./RequestDecisionPanel";
import type { FlashToast } from "./types";

/** Situações em que o pedido ainda está aberto no servidor. */
const OPEN_STATUSES = ["aguardando", "ajuste_solicitado"];

/** Quantas pessoas citadas cabem na linha da lista; as outras viram "e mais N". */
const PEOPLE_IN_ROW = 3;

function rowTitle(req: CellRequest): string {
  const type = requestTypeLabel(req.tipo);
  if (req.tipo === "nomear_lider") {
    return `${type} · ${req.candidato_nome ?? "Candidato"} → ${req.celula_nome ?? "Célula"}`;
  }
  return req.celula_nome ? `${type} · ${req.celula_nome}` : type;
}

function peopleLine(req: CellRequest): string | null {
  const people = citedPeople(req);
  if (people.length === 0) return null;
  const others = people.length - PEOPLE_IN_ROW;
  return `Pessoas citadas: ${people.slice(0, PEOPLE_IN_ROW).join(", ")}${others > 0 ? ` e mais ${others}` : ""}`;
}

export function RequestsPanel({
  token,
  onToast,
  onChanged,
  initialRequestId,
}: {
  token: string;
  initialRequestId?: string | null;
  onToast: FlashToast;
  /** Notifica a casca para recarregar os badges do dashboard após uma decisão. */
  onChanged?: () => void;
}) {
  const [items, setItems] = useState<CellRequest[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [targetNotice, setTargetNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (mode: "initial" | "reload", requestId?: string | null) => {
      if (mode === "initial") setLoading(true);
      setError(null);
      setTargetNotice(null);
      let target: CellRequest | null = null;
      if (requestId) {
        try {
          const request = await getRequest(token, requestId);
          if (request.id === requestId && request.status === "aguardando") {
            target = request;
          } else {
            setTargetNotice("Esta solicitação não está mais aguardando decisão.");
          }
        } catch (err) {
          setTargetNotice(err instanceof ApiError && err.status === 404
            ? "Esta solicitação não está mais disponível."
            : "Não foi possível abrir a solicitação escolhida.");
        }
      }
      try {
        const pages = await Promise.all(OPEN_STATUSES.map((status) => listRequests(token, status)));
        const open = pages.flatMap((page) => page.items);
        if (target) {
          const index = open.findIndex((item) => item.id === requestId);
          if (index === -1) open.unshift(target);
          else if (open[index]?.status !== "aguardando") {
            target = null;
            setTargetNotice("Esta solicitação não está mais aguardando decisão.");
          }
        }
        setItems(open);
        const targetId = target?.id ?? null;
        setSelectedId((prev) => requestId ? targetId : (prev && open.some((i) => i.id === prev) ? prev : null));
        setLoaded(true);
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Não foi possível carregar as solicitações.");
      } finally {
        setLoading(false);
      }
    },
    [token],
  );

  useEffect(() => {
    void load("initial", initialRequestId);
  }, [load, initialRequestId]);

  const handleDecided = useCallback(
    (updated: CellRequest) => {
      // Decidida ou devolvida: sai de onde estava; a recarga a põe no grupo certo.
      setItems((prev) => prev.filter((i) => i.id !== updated.id));
      setSelectedId(null);
      onChanged?.();
      void load("reload");
    },
    [load, onChanged],
  );

  function handleReconciled(updated: CellRequest) {
    setItems((current) => current.map((item) => item.id === updated.id ? updated : item));
    onChanged?.();
  }

  const selected = items.find((i) => i.id === selectedId) ?? null;
  const waiting = items.filter((i) => i.status === "aguardando");
  const returned = items.filter((i) => i.status === "ajuste_solicitado");
  const showSkeleton = loading && !loaded;

  const renderRow = (req: CellRequest) => (
    <button
      type="button"
      key={req.id}
      className={`req-row${selectedId === req.id ? " active" : ""}`}
      onClick={() => setSelectedId(req.id)}
      aria-pressed={selectedId === req.id}
    >
      <span style={{ minWidth: 0 }}>
        <span className="nm" style={{ display: "block" }}>
          {rowTitle(req)}
        </span>
        {[
          req.solicitante_nome ? `Pedido por ${req.solicitante_nome}` : null,
          peopleLine(req),
          formatPublishedAt(req.created_at),
        ]
          .filter(Boolean)
          .map((line) => (
            <span className="sub" style={{ display: "block" }} key={line}>
              {line}
            </span>
          ))}
      </span>
      <RequestStatusPill status={req.status} />
    </button>
  );

  return (
    <div className="central-md">
      <section className="card" aria-label="Fila de solicitações">
        <div className="panel-title">
          <Icon name="bell" /> Aguardando
          {waiting.length ? <span className="count">· {waiting.length}</span> : null}
        </div>

        {targetNotice ? <DsBanner kind="degraded">{targetNotice}</DsBanner> : null}

        {error ? (
          <DsBanner
            kind="error"
            action={
              <DsButton variant="secondary" onClick={() => void load("initial", initialRequestId)} disabled={loading}>
                Tentar novamente
              </DsButton>
            }
          >
            {error}
          </DsBanner>
        ) : null}

        {showSkeleton ? (
          <div className="section-body">
            {Array.from({ length: 3 }).map((_, i) => (
              <div className="sk-line sk-lg" key={i} style={{ marginBottom: "var(--s3)" }} />
            ))}
          </div>
        ) : (
          <div>
            {waiting.map(renderRow)}
            {/* Com erro não se sabe se a fila está vazia: fica só o aviso, com o "Tentar novamente". */}
            {waiting.length === 0 && !error ? (
              <DsEmptyState illustration={<Icon name="check" />} title="Nenhuma solicitação aguardando." />
            ) : null}
            {returned.length ? (
              <>
                <div className="panel-title">
                  <Icon name="refresh" /> Devolvidos para ajuste
                  <span className="count">· {returned.length}</span>
                </div>
                {returned.map(renderRow)}
              </>
            ) : null}
          </div>
        )}
      </section>

      {selected ? (
        <RequestDecisionPanel
          key={selected.id}
          token={token}
          request={selected}
          focusOnOpen={selected.id === initialRequestId}
          onDecided={handleDecided}
          onReconciled={handleReconciled}
          onToast={onToast}
          onClose={() => setSelectedId(null)}
        />
      ) : (
        <section className="card" aria-label="Detalhe da solicitação">
          <DsEmptyState
            illustration={<Icon name="document" />}
            title="Selecione uma solicitação"
            hint="Escolha um item da fila ao lado para revisar e decidir."
          />
        </section>
      )}
    </div>
  );
}
