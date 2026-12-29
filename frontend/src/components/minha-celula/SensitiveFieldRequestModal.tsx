"use client";

import "../cells/operations-ux-v2.css";

/**
 * US-13 — Solicitação de alteração de campo SENSÍVEL da célula (líder → Central).
 * Campos sensíveis (dia, horário, endereço, anfitrião, auxiliar) NUNCA são salvos
 * direto: viram uma Solicitação que nasce 'aguardando' e não altera o dado real
 * (RF-14). Transferir/remover membro NÃO parte desta tela (gestão de membros é da
 * Central — M7B-W1.3). O payload por tipo espelha EXATAMENTE o backend
 * (cell_requests.py). O 409 na criação é explicado no próprio diálogo.
 * Sucesso: "Solicitação enviada para aprovação.".
 * Com `request`, refaz a solicitação que a Central devolveu: abre com o que foi
 * pedido e com a observação dela, e reenvia em vez de criar outra.
 */
import { useState } from "react";

import { DsBanner } from "@/components/ds/Banner";
import { DsButton } from "@/components/ds/Button";
import { Dialog as DsDialog } from "@/components/ds/Dialog";
import { Field } from "@/components/ui/Field";
import { Icon } from "@/lib/icons";
import { ApiError } from "@/lib/dashboard-api";
import {
  createRequest,
  resubmitRequest,
  CellRequestConflictError,
  type CellRequest,
} from "@/lib/cell-requests-api";
import type { CellMember } from "@/lib/cells-api";
import { outsiderLabel } from "@/lib/cell-request-view";
import { ReturnedRequestNote } from "./ReturnedRequestNote";
import type { FlashToast } from "./types";
import { useRequestFormScope } from "./useRequestFormScope";

/** Tipos de campo sensível da célula que o líder pode solicitar por esta tela. */
export type SensitiveCellRequestType =
  | "alterar_dia"
  | "alterar_horario"
  | "alterar_endereco"
  | "alterar_anfitriao"
  | "alterar_auxiliar";

const HORA_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

const DAYS = [
  "Domingo",
  "Segunda-feira",
  "Terça-feira",
  "Quarta-feira",
  "Quinta-feira",
  "Sexta-feira",
  "Sábado",
];

/** O único campo que cada tipo propõe: a chave no servidor e o nome na tela. */
const FIELDS: Record<SensitiveCellRequestType, { key: string; name: string }> = {
  alterar_dia: { key: "dia_reuniao", name: "dia da reunião" },
  alterar_horario: { key: "horario", name: "horário" },
  alterar_endereco: { key: "endereco", name: "endereço" },
  alterar_anfitriao: { key: "anfitriao_id", name: "anfitrião" },
  alterar_auxiliar: { key: "auxiliar_id", name: "auxiliar" },
};

export function isSensitiveType(tipo: string): tipo is SensitiveCellRequestType {
  return tipo in FIELDS;
}

export function SensitiveFieldRequestModal({
  token,
  editorContext,
  cellId,
  tipo,
  members,
  request,
  onClose,
  onToast,
  onCreated,
}: {
  token: string;
  editorContext?: string;
  cellId: string;
  tipo: SensitiveCellRequestType;
  /** Membros ativos (para anfitrião/auxiliar). */
  members: CellMember[];
  /** Solicitação devolvida pela Central, para corrigir e reenviar. */
  request?: CellRequest;
  onClose: () => void;
  onToast: FlashToast;
  onCreated: () => void;
}) {
  const { key, name } = FIELDS[tipo];
  const isPerson = tipo === "alterar_anfitriao" || tipo === "alterar_auxiliar";
  const asked = String(request?.payload_proposto[key] ?? "");
  const askedOutsider = isPerson && asked !== "" && !members.some((m) => m.pessoa_id === asked);
  const [value, setValue] = useState(asked);
  const [motivo, setMotivo] = useState("");
  const [busy, setBusy] = useState(false);
  const scopedResponse = !request || editorContext !== undefined;
  const scope = useRequestFormScope(editorContext ?? token, cellId);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);

  const horaError =
    tipo === "alterar_horario" && value.trim() && !HORA_RE.test(value.trim())
      ? "Use o formato 24h HH:MM (ex.: 20:00)."
      : undefined;

  async function submit() {
    setTouched(true);
    if (horaError) return;
    if (!value.trim()) {
      setError("Preencha os campos obrigatórios da solicitação.");
      return;
    }
    const payload = { [key]: value.trim() };
    const generation = scope.current;
    setBusy(true);
    setError(null);
    try {
      if (request) {
        await resubmitRequest(token, request.id, payload);
      } else {
        await createRequest(token, {
          celula_id: cellId,
          tipo,
          payload_proposto: payload,
          motivo: motivo.trim() || null,
        });
      }
      if (scopedResponse && scope.current !== generation) return;
      onToast({ kind: "ok", text: request ? "Solicitação reenviada." : "Solicitação enviada para aprovação." });
      onCreated();
      onClose();
    } catch (err) {
      if (scopedResponse && scope.current !== generation) return;
      const text =
        err instanceof CellRequestConflictError
          ? err.message
          : err instanceof ApiError
            ? err.message
            : "Não foi possível enviar a solicitação.";
      setError(text);
      if (request || !(err instanceof CellRequestConflictError)) onToast({ kind: "err", text });
    } finally {
      if (!scopedResponse || scope.current === generation) setBusy(false);
    }
  }

  return (
    // Gate 9: shell migrado mecanicamente para o DsDialog (Esc/trap/
    // backdrop/retorno de foco do primitive; fechar bloqueado em busy).
    <DsDialog className="ops-dialog"
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      title={request ? `Ajustar solicitação: ${name}` : `Solicitar alteração — ${name}`}
      description={
        request
          ? "A Central devolveu esta solicitação. Corrija e reenvie; o dado só muda após a aprovação."
          : "Campos sensíveis não mudam na hora. Esta solicitação vai para a Central aprovar; o dado só muda após a aprovação."
      }
    >
      <>

      {request ? <ReturnedRequestNote request={request} citesOutsider={askedOutsider} /> : null}

      {error ? <DsBanner kind="error">{error}</DsBanner> : null}

        <form
          className="modal-form ops-dialog"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          {tipo === "alterar_dia" ? (
            <div className="field">
              <label htmlFor="req-dia">Novo dia da reunião</label>
              <select
                id="req-dia"
                data-autofocus=""
                value={value}
                onChange={(e) => setValue(e.target.value)}
                disabled={busy}
              >
                <option value="">Selecione…</option>
                {DAYS.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          {tipo === "alterar_horario" ? (
            <Field
              label="Novo horário"
              type="time"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              error={horaError}
              disabled={busy}
              data-autofocus=""
            />
          ) : null}

          {tipo === "alterar_endereco" ? (
            <div className="field">
              <label htmlFor="req-endereco">Novo endereço</label>
              <textarea
                id="req-endereco"
                data-autofocus=""
                rows={2}
                value={value}
                onChange={(e) => setValue(e.target.value)}
                disabled={busy}
                maxLength={300}
                placeholder="Rua, número, bairro, referência…"
              />
            </div>
          ) : null}

          {isPerson ? (
            <div className="field">
              <label htmlFor="req-pessoa">
                {tipo === "alterar_anfitriao" ? "Novo anfitrião" : "Novo auxiliar"}
              </label>
              <select
                id="req-pessoa"
                data-autofocus=""
                value={value}
                onChange={(e) => setValue(e.target.value)}
                disabled={busy}
              >
                <option value="">Selecione…</option>
                {askedOutsider ? (
                  <option value={asked}>{outsiderLabel(request?.nomes_citados, asked)}</option>
                ) : null}
                {members.map((m) => (
                  <option key={m.pessoa_id} value={m.pessoa_id}>
                    {m.nome}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          {request ? (
            // O servidor não aceita trocar o motivo no reenvio.
            <p className="muted-note">
              {request.motivo ? (
                <>
                  <strong>Motivo enviado:</strong> {request.motivo}
                  <br />
                </>
              ) : null}
              Para mudar o motivo, cancele esta solicitação e faça outra.
            </p>
          ) : (
            <div className="field">
              <label htmlFor="req-motivo">Motivo (opcional)</label>
              <textarea
                id="req-motivo"
                rows={2}
                value={motivo}
                onChange={(e) => setMotivo(e.target.value)}
                disabled={busy}
                maxLength={500}
                placeholder="Explique o motivo para a Central."
              />
            </div>
          )}

          <div className="modal-foot">
            <DsButton variant="tertiary" onClick={onClose} disabled={busy}>
              Cancelar
            </DsButton>
            <DsButton type="submit" loading={busy} disabled={touched && Boolean(horaError)}>
              <Icon name="send" />
              <span>{busy ? "Enviando…" : request ? "Reenviar solicitação" : "Enviar solicitação"}</span>
            </DsButton>
          </div>
        </form>
      </>
    </DsDialog>
  );
}
