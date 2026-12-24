"use client";

import "../cells/operations-ux-v2.css";

/**
 * Detalhe de um evento da agenda (EVT-4). Mostra título, quando (data/hora ou
 * recorrência), descrição, status/origem/recorrência e o estado de sync com o
 * Google, e oferece as ações Editar / Excluir / Confirmar.
 *
 *  - Ações só com `canManage` (pastor/admin — espelha o gate do backend); sem
 *    privilégio, evento 'a_confirmar' mostra aviso informativo (spec §5.3).
 *  - Editar: só para eventos com data fixa — recorrentes (data=null) não podem
 *    ser editados sem `dia_semana`, que o EventOut não expõe (EVT-1).
 *  - Excluir: confirmação em dois passos no próprio rodapé (sem prompt do browser).
 *  - Confirmar: só aparece quando status='a_confirmar' (POST /events/{id}/confirm).
 *
 * Wave Visual W3: migração mecânica para o DsDialog (Esc/trap/backdrop/retorno
 * de foco do primitive; fechar bloqueado em busy) — mesmas ações, callbacks e
 * textos de antes.
 */
import { useState } from "react";

import { Dialog as DsDialog } from "@/components/ds/Dialog";
import { Button } from "@/components/ui/Button";
import { formatLongDate, TIPO_LABEL, type EventItem } from "@/lib/events-api";
import { Icon, type IconKey } from "@/lib/icons";

/** status do evento -> rótulo + variante de .pill. */
const STATUS_LABEL: Record<string, { text: string; cls: string }> = {
  confirmado: { text: "Confirmado", cls: "ok" },
  // P0b-1: vermelho (spec) — antes "warn" (âmbar), que fica reservado ao estado
  // não-sincronizado (ortogonal, ver EventItem.sincronizado abaixo).
  a_confirmar: { text: "A confirmar", cls: "danger" },
  cancelado: { text: "Cancelado", cls: "danger" },
};

function DetailRow({ icon, label, value }: { icon: IconKey; label: string; value: string }) {
  return (
    <div style={{ display: "flex", gap: "10px", alignItems: "flex-start" }}>
      <span style={{ color: "var(--muted)", marginTop: "2px", flex: "none" }}>
        <Icon name={icon} />
      </span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: "12px", color: "var(--muted)" }}>{label}</div>
        <div
          style={{
            fontSize: "13.5px",
            color: "var(--fg)",
            fontWeight: 540,
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
          }}
        >
          {value}
        </div>
      </div>
    </div>
  );
}

export function EventDetailModal({
  event,
  canManage,
  busy,
  error,
  onClose,
  onEdit,
  onDelete,
  onConfirm,
}: {
  event: EventItem;
  /** P0a: pastor/admin — libera Editar/Excluir/Confirmar (gate real no backend). */
  canManage: boolean;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onConfirm: () => void;
}) {
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const status = event.status ? STATUS_LABEL[event.status] : undefined;
  const canEdit = canManage && event.data != null;
  const canConfirm = canManage && event.status === "a_confirmar";

  const when = event.data
    ? `${formatLongDate(event.data)}${event.hora ? ` · ${event.hora}` : ""}`
    : `Recorrente${event.recorrencia === "semanal" ? " · semanal" : ""}${
        event.hora ? ` · ${event.hora}` : ""
      }`;

  const showPills = Boolean(status || event.tipo || event.origem || event.recorrencia);

  return (
    <DsDialog className="ops-dialog"
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      title={event.titulo}
      footer={
        canManage ? (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {canConfirm ? (
              <Button
                variant="primary"
                size="sm"
                onClick={onConfirm}
                loading={busy}
                loadingText="Confirmando…"
              >
                <Icon name="check" /> Confirmar
              </Button>
            ) : null}

            {canEdit ? (
              <button type="button" className="btn btn-sm" onClick={onEdit} disabled={busy}>
                Editar
              </button>
            ) : null}

            {confirmingDelete ? (
              <Button
                variant="danger"
                size="sm"
                onClick={onDelete}
                loading={busy}
                loadingText="Excluindo…"
              >
                Confirmar exclusão
              </Button>
            ) : (
              <button
                type="button"
                className="btn btn-sm btn-danger"
                onClick={() => setConfirmingDelete(true)}
                disabled={busy}
              >
                <Icon name="trash" /> Excluir
              </button>
            )}
          </div>
        ) : undefined
      }
    >
      {error ? (
        <div className="error-banner" role="alert" style={{ marginBottom: "var(--s3)" }}>
          <Icon name="alert" />
          <span>{error}</span>
        </div>
      ) : null}

      <div style={{ display: "flex", flexDirection: "column", gap: "var(--s3)" }}>
        <DetailRow icon="calendar" label="Quando" value={when} />
        {event.descricao ? (
          <DetailRow icon="document" label="Descrição" value={event.descricao} />
        ) : null}

        {showPills ? (
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
            {status ? <span className={`pill ${status.cls}`}>{status.text}</span> : null}
            {event.tipo ? (
              <span className={`pill tipo-${event.tipo}`}>{TIPO_LABEL[event.tipo]}</span>
            ) : null}
            {event.origem ? (
              <span className="pill muted">
                {event.origem === "google" ? "Importado do Google" : "Manual"}
              </span>
            ) : null}
            {event.recorrencia ? (
              <span className="pill accent">
                {event.recorrencia === "semanal" ? "Semanal" : "Recorrente"}
              </span>
            ) : null}
          </div>
        ) : null}

        <DetailRow
          icon="link"
          label="Google Calendar"
          value={event.sincronizado ? "Sincronizado" : "Evento local — não enviado ao Google"}
        />

        {!canManage && event.status === "a_confirmar" ? (
          <p className="sub" style={{ margin: 0 }}>
            Este evento ainda será confirmado pela liderança. O sistema ainda não avisa
            quando isso acontece: acompanhe por aqui, na Agenda.
          </p>
        ) : null}
      </div>
    </DsDialog>
  );
}
