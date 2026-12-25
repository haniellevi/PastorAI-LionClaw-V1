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
import { useState } from "react";

import { DsButton } from "@/components/ds/Button";
import { DsField } from "@/components/ds/Field";
import { DsIconButton } from "@/components/ds/IconButton";
import { StatusPill, type PillTone } from "@/components/dashboard/StatusPill";
import { Icon } from "@/lib/icons";
import { ApiError } from "@/lib/dashboard-api";
import { proposalRows, requestTypeLabel } from "@/lib/cell-request-view";
import {
  approveRequest,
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

export function RequestDecisionPanel({
  token,
  request,
  onDecided,
  onToast,
  onClose,
}: {
  token: string;
  request: CellRequest;
  onDecided: (updated: CellRequest) => void;
  onToast: FlashToast;
  /** Fechar o detalhe (útil no mobile empilhado). */
  onClose?: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [mode, setMode] = useState<Mode>(null);
  const [observacao, setObservacao] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | "approve" | "reject" | "adjust">(null);

  /** Está com o líder para corrigir: o servidor só deixa a Central rejeitar. */
  const isReturned = request.status === "ajuste_solicitado";
  const isAbertura = request.tipo === "abrir_celula";
  const isNomeacao = request.tipo === "nomear_lider" || isAbertura;
  const isMultiplicacao = request.tipo === "multiplicacao";
  const proposal = proposalRows(request);

  async function approve() {
    if (busy || (isNomeacao && !confirmed)) return;
    setBusy("approve");
    setFieldError(null);
    try {
      const key = isMultiplicacao
        ? (globalThis.crypto?.randomUUID?.() ?? `mult-${request.id}-${Date.now()}`)
        : undefined;
      const updated = await approveRequest(token, request.id, key, isNomeacao ? { confirmar_execucao: confirmed, versao_proposta: request.versao_proposta! } : undefined);
      onToast({ kind: "ok", text: "Solicitação aprovada." });
      onDecided(updated);
    } catch (err) {
      onToast({
        kind: "err",
        text: err instanceof ApiError ? err.message : "Não foi possível aprovar a solicitação.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function submitObservacao() {
    if (busy) return;
    const text = observacao.trim();
    if (!text) {
      setFieldError("Escreva uma observação para o líder.");
      return;
    }
    const action = mode === "reject" ? "reject" : "adjust";
    setBusy(action);
    setFieldError(null);
    try {
      const updated =
        action === "reject"
          ? await rejectRequest(token, request.id, text)
          : await requestAdjustment(token, request.id, text);
      onToast({
        kind: "ok",
        text: action === "reject" ? "Solicitação rejeitada." : "Ajuste solicitado ao líder.",
      });
      onDecided(updated);
    } catch (err) {
      const message =
        err instanceof ApiError ? err.message : "Não foi possível concluir a decisão.";
      // 422 (observação ausente/ inválida) vira mensagem no campo.
      if (err instanceof ApiError && err.status === 422) {
        setFieldError(message);
      } else {
        onToast({ kind: "err", text: message });
      }
    } finally {
      setBusy(null);
    }
  }

  const anyBusy = busy !== null;

  return (
    <section className="card" aria-label="Decisão da solicitação">
      <div className="panel-title">
        <Icon name="document" /> {requestTypeLabel(request.tipo)}
        <div className="right">
          <RequestStatusPill status={request.status} />
          {onClose ? (
            <DsIconButton label="Fechar detalhe" onClick={onClose} className="cc-req-close">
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

        {isNomeacao && request.status === "aguardando" ? <label>
          <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} disabled={anyBusy} />
          {isAbertura ? "Confirmo que aprovar cria a célula e nomeia o líder imediatamente." : "Confirmo que aprovar executa imediatamente a troca de líder desta célula."}
        </label> : null}
        {mode ? (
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
            <div className="chip-actions" style={{ marginTop: "var(--s3)" }}>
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
          <div className="chip-actions" style={{ marginTop: "var(--s3)" }}>
            {isReturned ? null : (
              <>
                <DsButton variant="primary" onClick={() => void approve()} loading={busy === "approve"} disabled={anyBusy || (isNomeacao && (!confirmed || !request.versao_proposta))}>
                  <Icon name="check" />
                  <span>Aprovar</span>
                </DsButton>
                <DsButton variant="secondary" onClick={() => setMode("adjust")} disabled={anyBusy}>
                  <Icon name="refresh" />
                  <span>Pedir ajuste</span>
                </DsButton>
              </>
            )}
            <DsButton variant="danger" onClick={() => setMode("reject")} disabled={anyBusy}>
              <Icon name="close" />
              <span>Rejeitar</span>
            </DsButton>
          </div>
        )}
      </div>
    </section>
  );
}
