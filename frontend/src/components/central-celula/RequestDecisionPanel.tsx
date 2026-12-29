"use client";

/**
 * US-15 — Painel de decisão da solicitação (detalhe do master-detail). A Central
 * decide SEM editar o payload proposto (leitura apenas):
 *   • Aprovar — aguarda o servidor (loading no botão); multiplicação envia
 *     idempotency_key (reprocessar não duplica);
 *   • Rejeitar / Pedir ajuste — exigem `observacao_central` (validado no campo
 *     antes de enviar; 422 do servidor vira mensagem no campo).
 * Cada ação recarrega a fila via onDecided. Copy pt-BR (E17).
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { DsBanner } from "@/components/ds/Banner";
import { DsButton } from "@/components/ds/Button";
import { DsField } from "@/components/ds/Field";
import { DsIconButton } from "@/components/ds/IconButton";
import { StatusPill, type PillTone } from "@/components/dashboard/StatusPill";
import { Icon } from "@/lib/icons";
import { ApiError } from "@/lib/dashboard-api";
import { canBeAdjusted, MULTIPLICATION_LEADER_MISSING, proposalRows, refusalText, requestTypeLabel } from "@/lib/cell-request-view";
import {
  approveRequest,
  CellRequestLeaderMissingError,
  getRequest,
  rejectRequest,
  requestAdjustment,
  type CellRequest,
} from "@/lib/cell-requests-api";
import { formatPublishedAt } from "@/components/minha-celula/format";
import type { FlashToast } from "./types";

const STATUS_META: Record<string, { label: string; tone: PillTone }> = {
  aguardando: { label: "Aguardando", tone: "warn" },
  ajuste_solicitado: { label: "Ajuste solicitado", tone: "accent" },
  aprovada: { label: "Aprovada", tone: "ok" },
  rejeitada: { label: "Rejeitada", tone: "danger" },
  cancelada: { label: "Cancelada", tone: "muted" },
};

export function RequestStatusPill({ status }: { status: string }) {
  const { label, tone } = STATUS_META[status] ?? { label: status, tone: "muted" as PillTone };
  return <StatusPill tone={tone}>{label}</StatusPill>;
}

type Mode = null | "reject" | "adjust";

type RequestDecisionProps = {
  token: string;
  request: CellRequest;
  onDecided: (updated: CellRequest) => void;
  onReconciled?: (updated: CellRequest) => void;
  onToast: FlashToast;
  /** Fechar o detalhe (útil no mobile empilhado). */
  onClose?: () => void;
  focusOnOpen?: boolean;
};

export function RequestDecisionPanel(props: RequestDecisionProps) {
  const { token, request } = props;
  const context = JSON.stringify([token, request.id, request.tipo, request.celula_id, request.solicitante_id]);
  return <RequestDecision key={context} {...props} />;
}

function requestVersion(request: CellRequest): string {
  return JSON.stringify([request.status, request.updated_at, request.versao_proposta]);
}

function RequestDecision({
  token,
  request: initialRequest,
  onDecided,
  onReconciled,
  onToast,
  onClose,
  focusOnOpen = false,
}: RequestDecisionProps) {
  const detailRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!focusOnOpen) return;
    detailRef.current?.scrollIntoView?.({ block: "start" });
    detailRef.current?.focus({ preventScroll: true });
  }, [focusOnOpen]);
  const inFlight = useRef<symbol | null>(null);
  const initialVersion = requestVersion(initialRequest);
  const [seenVersion, setSeenVersion] = useState(initialVersion);
  const [snapshot, setSnapshot] = useState<CellRequest | null>(null);
  const [needsCheck, setNeedsCheck] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** O que o servidor respondeu na última recusa, enquanto o pedido continua o mesmo. */
  const [refusal, setRefusal] = useState<string | null>(null);
  // A última recusa pode mudar. A origem continua impedindo o reenvio na mesma versão.
  const [adjustmentBlocked, setAdjustmentBlocked] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  // O aviso entra onde estavam os botões. Ele fica à vista com eles e recebe o foco, que
  // se perderia porque o botão tocado some durante a conferência.
  useEffect(() => {
    if (!notice) return;
    actionsRef.current?.scrollIntoView?.({ block: "nearest" });
    if (!detailRef.current?.contains(document.activeElement)) noticeRef.current?.focus({ preventScroll: true });
  }, [notice]);
  const request = snapshot ?? initialRequest;
  const version = requestVersion(request);
  useLayoutEffect(() => () => {
    inFlight.current = null;
  }, [version]);
  const canDecide = request.status === "aguardando" || request.status === "ajuste_solicitado";
  const [confirmed, setConfirmed] = useState(false);
  const [mode, setMode] = useState<Mode>(null);
  const [observacao, setObservacao] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | "approve" | "reject" | "adjust">(null);

  if (seenVersion !== initialVersion) {
    setSeenVersion(initialVersion);
    // A fila também recebe a versão que esta tela acabou de conferir.
    if (!snapshot || requestVersion(snapshot) !== initialVersion) {
      setSnapshot(null);
      setNeedsCheck(false);
      setNotice(null);
      setRefusal(null);
      setAdjustmentBlocked(false);
      setConfirmed(false);
      setMode(null);
      setObservacao("");
      setFieldError(null);
      setBusy(null);
    }
  }

  /** Está com o líder para corrigir: o servidor só deixa a Central rejeitar. */
  const isReturned = request.status === "ajuste_solicitado";
  const isAbertura = request.tipo === "abrir_celula";
  const isNomeacao = request.tipo === "nomear_lider" || isAbertura;
  const isMultiplicacao = request.tipo === "multiplicacao";
  const proposal = proposalRows(request);
  const allowsAdjustment = request.status === "aguardando" && !adjustmentBlocked && canBeAdjusted(request.tipo, null);

  /** Relê o pedido depois de uma decisão que não passou. O motivo da recusa só vale se ele não mudou. */
  async function reconcile(refused: string | null, operation: symbol) {
    setRefusal(refused);
    setNeedsCheck(true);
    setConfirmed(false);
    setNotice("Conferindo a situação da solicitação…");
    try {
      const current = await getRequest(token, request.id);
      if (inFlight.current !== operation) return;
      if (current.id !== request.id) throw new Error();
      setSnapshot(current);
      onReconciled?.(current);
      setNeedsCheck(false);
      const unchanged = request.updated_at != null && requestVersion(current) === version;
      const reason = unchanged ? refused : null;
      const blocked = unchanged && (adjustmentBlocked || !canBeAdjusted(current.tipo, reason));
      const canAdjust = current.status === "aguardando" && !blocked && canBeAdjusted(current.tipo, null);
      setAdjustmentBlocked(blocked);
      setRefusal(reason);
      if (mode === "adjust" && !canAdjust) setMode(null);
      setNotice(reason ? refusalText(request.tipo, reason, canAdjust) : (current.status === "aguardando" || current.status === "ajuste_solicitado"
        ? "Situação atualizada. Revise a solicitação antes de decidir novamente."
        : "A situação atual foi confirmada. Esta solicitação não aceita outra decisão."));
    } catch {
      if (inFlight.current === operation) {
        setNotice("Não foi possível confirmar a situação. Confira novamente antes de decidir.");
      }
    }
  }

  async function retryRead() {
    if (inFlight.current) return;
    const operation = Symbol();
    inFlight.current = operation;
    try {
      await reconcile(refusal, operation);
    } finally {
      if (inFlight.current === operation) inFlight.current = null;
    }
  }

  const refusedWith = (err: unknown) => (err instanceof ApiError && err.status === 409 ? err.message : null);

  function requiresRead(err: unknown) {
    return !(err instanceof ApiError) || [0, 408, 409].includes(err.status) || err.status >= 500;
  }

  async function approve() {
    if (inFlight.current || needsCheck || request.status !== "aguardando" || (isNomeacao && !confirmed)) return;
    const operation = Symbol();
    inFlight.current = operation;
    setBusy("approve");
    setFieldError(null);
    try {
      const key = isMultiplicacao
        ? (globalThis.crypto?.randomUUID?.() ?? `mult-${request.id}-${Date.now()}`)
        : undefined;
      const updated = await approveRequest(token, request.id, key, isNomeacao ? { confirmar_execucao: confirmed, versao_proposta: request.versao_proposta! } : undefined, request.updated_at);
      if (inFlight.current !== operation) return;
      onToast({ kind: "ok", text: "Solicitação aprovada." });
      onDecided(updated);
    } catch (err) {
      if (inFlight.current !== operation) return;
      if (isMultiplicacao && err instanceof CellRequestLeaderMissingError) {
        await reconcile(MULTIPLICATION_LEADER_MISSING, operation);
      } else if (requiresRead(err)) await reconcile(refusedWith(err), operation);
      else onToast({ kind: "err", text: err instanceof ApiError ? err.message : "Não foi possível aprovar a solicitação." });
    } finally {
      if (inFlight.current === operation) {
        inFlight.current = null;
        setBusy(null);
      }
    }
  }

  async function submitObservacao() {
    if (inFlight.current || needsCheck || !canDecide || !mode || (mode === "adjust" && !allowsAdjustment)) return;
    const text = observacao.trim();
    if (!text) {
      setFieldError("Escreva uma observação para o líder.");
      return;
    }
    const action = mode === "reject" ? "reject" : "adjust";
    const operation = Symbol();
    inFlight.current = operation;
    setBusy(action);
    setFieldError(null);
    try {
      const updated =
        action === "reject"
          ? await rejectRequest(token, request.id, text, request.updated_at)
          : await requestAdjustment(token, request.id, text, request.updated_at);
      if (inFlight.current !== operation) return;
      onToast({
        kind: "ok",
        text: action === "reject" ? "Solicitação rejeitada." : "Ajuste solicitado ao líder.",
      });
      onDecided(updated);
    } catch (err) {
      if (inFlight.current !== operation) return;
      const message =
        err instanceof ApiError ? err.message : "Não foi possível concluir a decisão.";
      // 422 (observação ausente/ inválida) vira mensagem no campo.
      if (err instanceof ApiError && err.status === 422) {
        setFieldError(message);
      } else if (requiresRead(err)) {
        await reconcile(refusedWith(err), operation);
      } else {
        onToast({ kind: "err", text: message });
      }
    } finally {
      if (inFlight.current === operation) {
        inFlight.current = null;
        setBusy(null);
      }
    }
  }

  const anyBusy = busy !== null;

  return (
    <section ref={detailRef} id="central-decisao" tabIndex={focusOnOpen ? -1 : undefined} className="card" aria-label="Decisão da solicitação">
      <div className="panel-title">
        <Icon name="document" /> {requestTypeLabel(request.tipo)}
        <div className="right">
          <RequestStatusPill status={request.status} />
          {onClose ? (
            <DsIconButton label="Fechar detalhe" disabled={anyBusy} onClick={onClose} className="cc-req-close">
              <Icon name="close" />
            </DsIconButton>
          ) : null}
        </div>
      </div>

      <div className="section-body">
        {request.created_at ? (
          <div className="req-time" style={{ color: "var(--muted)", fontSize: 12 }}>
            Recebida em {formatPublishedAt(request.created_at)}
          </div>
        ) : null}

        {request.motivo ? (
          <p className="muted-note" style={{ marginTop: "var(--s2)" }}>
            <strong>Motivo do líder:</strong> {request.motivo}
          </p>
        ) : null}

        {isNomeacao ? <p><strong>{request.candidato_nome ?? "Pessoa sem nome disponível"}</strong> para liderar <strong>{request.celula_nome ?? String(request.payload_proposto.nome ?? "a célula")}</strong>. Proposta {request.versao_proposta}.</p> : null}
        {isAbertura && request.status === "aprovada" && request.celula_criada_id ? (
          <p><a href={`#celulas/${request.celula_criada_id}`}>Ver célula criada</a></p>
        ) : null}
        {/* De onde vem e o que propõe — LEITURA apenas (Central não edita). */}
        <dl className="payload-view">
          {request.celula_nome ? (
            <div>
              <dt>Célula</dt>
              <dd>{request.celula_nome}</dd>
            </div>
          ) : null}
          {request.solicitante_nome ? (
            <div>
              <dt>Quem pediu</dt>
              <dd>{request.solicitante_nome}</dd>
            </div>
          ) : null}
          {proposal.map(({ label, before, after }) => (
            <div key={label}>
              <dt>{label}</dt>
              {before ? <dd>Antes: {before}</dd> : null}
              <dd>{before ? `Depois: ${after}` : after}</dd>
            </div>
          ))}
          {proposal.length === 0 ? (
            <div>
              <dt>Proposta</dt>
              <dd>Sem dados adicionais.</dd>
            </div>
          ) : null}
        </dl>

        {request.observacao_central ? (
          <div className="notice-item origem-central" style={{ borderRadius: "var(--r-sm)" }}>
            <div className="notice-head">
              <Icon name="info" />
              <span className="notice-title">Observação da Central</span>
            </div>
            <p className="notice-body">{request.observacao_central}</p>
          </div>
        ) : null}

        {isReturned ? (
          <p className="muted-note" style={{ marginTop: "var(--s3)" }}>
            Este pedido voltou para o líder corrigir. Se ele não vai refazer, ou se a célula trocou de líder, rejeite
            para liberar um pedido novo.
          </p>
        ) : null}

        <div ref={actionsRef} className="req-decide">
        {notice ? (
          <div ref={noticeRef} tabIndex={-1} style={{ marginTop: "var(--s3)" }}>
            <DsBanner kind="degraded">{notice}</DsBanner>
            {needsCheck && !anyBusy ? (
              <div className="chip-actions">
                <DsButton variant="secondary" onClick={() => void retryRead()}>Conferir situação</DsButton>
              </div>
            ) : null}
          </div>
        ) : null}
        {isNomeacao && !needsCheck && request.status === "aguardando" ? <label>
          <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} disabled={anyBusy} />
          {isAbertura ? "Confirmo que aprovar cria a célula e nomeia o líder imediatamente." : "Confirmo que aprovar executa imediatamente a troca de líder desta célula."}
        </label> : null}
        {canDecide && !needsCheck ? (mode ? (
          <div style={{ marginTop: "var(--s3)" }}>
            <DsField
              label={`${mode === "reject" ? "Motivo da rejeição" : "O que ajustar"} (obrigatório)`}
              as="textarea"
              value={observacao}
              onChange={(e) => {
                setObservacao(e.target.value);
                if (fieldError) setFieldError(null);
              }}
              rows={3}
              maxLength={2000}
              error={fieldError ?? undefined}
              placeholder="Explique para o líder o que precisa ser revisto."
            />
            <div className="chip-actions">
              <DsButton
                variant={mode === "reject" ? "danger" : "primary"}
                onClick={() => void submitObservacao()}
                loading={busy === "reject" || busy === "adjust"}
              >
                {mode === "reject" ? "Confirmar rejeição" : "Enviar ajuste"}
              </DsButton>
              <DsButton
                variant="tertiary"
                onClick={() => {
                  setMode(null);
                  setObservacao("");
                  setFieldError(null);
                }}
                disabled={anyBusy}
              >
                Voltar
              </DsButton>
            </div>
          </div>
        ) : (
          <div className="chip-actions">
            {isReturned ? null : (
              <>
                <DsButton variant="primary" onClick={() => void approve()} loading={busy === "approve"} disabled={anyBusy || (isNomeacao && (!confirmed || !request.versao_proposta))}>
                  <Icon name="check" />
                  <span>Aprovar</span>
                </DsButton>
                {allowsAdjustment ? (
                  <DsButton variant="secondary" onClick={() => setMode("adjust")} disabled={anyBusy}>
                    <Icon name="refresh" />
                    <span>Pedir ajuste</span>
                  </DsButton>
                ) : null}
              </>
            )}
            <DsButton variant="danger" onClick={() => setMode("reject")} disabled={anyBusy}>
              <Icon name="close" />
              <span>Rejeitar</span>
            </DsButton>
          </div>
        )) : null}
        </div>
      </div>
    </section>
  );
}
