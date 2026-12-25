"use client";

import "../cells/operations-ux-v2.css";

/**
 * US — Solicitação de MULTIPLICAÇÃO (líder → Central). A multiplicação nasce como
 * Solicitação (`POST /cell-requests` tipo `multiplicacao`, RF-14): não multiplica
 * na hora, vai para a Central aprovar. Payload espelha `MultiplicacaoPayload`
 * (backend, extra="forbid"): nome_nova_celula + novo_lider_id + N membros
 * transferidos (o novo líder incluído, se for da célula) + descendência (opcional).
 * Com `request`, refaz a solicitação que a Central devolveu: abre com o que foi
 * pedido e com a observação dela, e reenvia em vez de criar outra.
 */
import { useEffect, useMemo, useState } from "react";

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
import { fetchContacts, type Contact } from "@/lib/contacts-api";
import type { CellMember } from "@/lib/cells-api";
import { outsiderLabel } from "@/lib/cell-request-view";
import { ReturnedRequestNote } from "./ReturnedRequestNote";
import type { FlashToast } from "./types";

export function MultiplicationRequestModal({
  token,
  cellId,
  members,
  request,
  onClose,
  onToast,
  onCreated,
}: {
  token: string;
  cellId: string;
  /** Membros ativos da célula (candidatos a novo líder / transferidos). */
  members: CellMember[];
  /** Solicitação devolvida pela Central, para corrigir e reenviar. */
  request?: CellRequest;
  onClose: () => void;
  onToast: FlashToast;
  onCreated: () => void;
}) {
  const asked = request?.payload_proposto ?? {};
  const askedLeader = String(asked.novo_lider_id ?? "");
  const askedMembers = Array.isArray(asked.membros_transferidos_ids) ? asked.membros_transferidos_ids.map(String) : [];
  const isMember = (id: string) => members.some((m) => m.pessoa_id === id);
  const askedLeaderOutsider = askedLeader !== "" && !isMember(askedLeader);
  /** Quem pode mudar de célula: os membros de hoje e quem o pedido já citava. */
  const transferable = [
    ...members,
    ...askedMembers
      .filter((id) => id !== askedLeader && !isMember(id))
      .map((id) => ({ pessoa_id: id, nome: outsiderLabel(request?.nomes_citados, id) })),
  ];

  const [nome, setNome] = useState(String(asked.nome_nova_celula ?? ""));
  const [novoLiderId, setNovoLiderId] = useState(askedLeader);
  // O líder entra sozinho na lista: se ele mudar, o anterior não fica marcado.
  const [selected, setSelected] = useState(() => new Set(askedMembers.filter((id) => id !== askedLeader)));
  const [descendencia, setDescendencia] = useState(String(asked.descendencia ?? ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Aptidão por pessoa (regra 2026-07-06): novo líder precisa ter feito o
  // Reencontro, não ser CSIM e não liderar célula ativa. Vem de api-contacts;
  // se a carga falhar, mantém tudo habilitado (o backend valida na aprovação).
  const [contactById, setContactById] = useState<Map<string, Contact> | null>(null);
  useEffect(() => {
    let alive = true;
    fetchContacts(token)
      .then((page) => {
        if (alive) setContactById(new Map(page.items.map((c) => [c.id, c])));
      })
      .catch(() => {
        /* sem dados de aptidão — degrade: backend bloqueia na aprovação */
      });
    return () => {
      alive = false;
    };
  }, [token]);

  function leaderBlockReason(pessoaId: string): string | null {
    const c = contactById?.get(pessoaId);
    if (!c) return null;
    if (c.semInteresse) return "fora da igreja";
    if (!c.aptoLider) return "ainda não fez o Reencontro";
    if (c.liderDeCelula) return "já lidera célula ativa";
    return null;
  }

  // O novo líder que é da célula vai junto com os transferidos. O de fora, não: o
  // servidor recusa transferir quem não está na célula de origem.
  const membroIds = useMemo(() => {
    const ids = new Set(selected);
    if (members.some((m) => m.pessoa_id === novoLiderId)) ids.add(novoLiderId);
    return [...ids];
  }, [selected, novoLiderId, members]);

  function toggle(pessoaId: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(pessoaId)) next.delete(pessoaId);
      else next.add(pessoaId);
      return next;
    });
  }

  async function submit() {
    if (!nome.trim()) {
      setError("Informe o nome da nova célula.");
      return;
    }
    if (!novoLiderId) {
      setError("Escolha o novo líder.");
      return;
    }
    // Só acontece ao refazer: o líder já vem escolhido, mesmo que hoje a lista não deixe escolhê-lo.
    const blocked = leaderBlockReason(novoLiderId);
    if (blocked) {
      const name = members.find((m) => m.pessoa_id === novoLiderId)?.nome ?? outsiderLabel(request?.nomes_citados, novoLiderId);
      setError(`Escolha outro líder. ${name}: ${blocked}.`);
      return;
    }
    if (membroIds.length === 0) {
      setError("Selecione ao menos um membro para a nova célula.");
      return;
    }
    const payload = {
      // Dia, endereço e outros que este formulário não mostra seguem como estavam.
      ...asked,
      nome_nova_celula: nome.trim(),
      novo_lider_id: novoLiderId,
      membros_transferidos_ids: membroIds,
      descendencia: descendencia.trim() || null,
    };
    setBusy(true);
    setError(null);
    try {
      if (request) await resubmitRequest(token, request.id, payload);
      else await createRequest(token, { celula_id: cellId, tipo: "multiplicacao", payload_proposto: payload });
      onToast({
        kind: "ok",
        text: request ? "Solicitação reenviada." : "Solicitação de multiplicação enviada para aprovação.",
      });
      onCreated();
      onClose();
    } catch (err) {
      const text =
        err instanceof CellRequestConflictError
          ? err.message
          : err instanceof ApiError
            ? err.message
            : "Não foi possível enviar a solicitação.";
      setError(text);
      onToast({ kind: "err", text });
    } finally {
      setBusy(false);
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
      title={request ? "Ajustar multiplicação" : "Solicitar multiplicação"}
      description={
        request
          ? "A Central devolveu esta solicitação. Corrija e reenvie; a nova célula só é criada após a aprovação."
          : "A multiplicação não acontece na hora: esta solicitação vai para a Central aprovar. A nova célula só é criada após a aprovação."
      }
    >
      <>

      {request ? (
        <ReturnedRequestNote
          request={request}
          citesOutsider={askedLeaderOutsider || transferable.length > members.length}
        />
      ) : null}

      {error ? <DsBanner kind="error">{error}</DsBanner> : null}

        <form
          className="modal-form ops-dialog"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field
            label="Nome da nova célula"
            placeholder="Ex.: Célula Filha"
            value={nome}
            onChange={(e) => setNome(e.target.value)}
            disabled={busy}
            maxLength={120}
            data-autofocus=""
          />

          <div className="field">
            <label htmlFor="mult-lider">Novo líder</label>
            <select
              id="mult-lider"
              value={novoLiderId}
              onChange={(e) => setNovoLiderId(e.target.value)}
              disabled={busy}
            >
              <option value="">Selecione…</option>
              {askedLeaderOutsider ? (
                <option value={askedLeader}>{outsiderLabel(request?.nomes_citados, askedLeader)}</option>
              ) : null}
              {members.map((m) => {
                const reason = leaderBlockReason(m.pessoa_id);
                return (
                  <option
                    key={m.pessoa_id}
                    value={m.pessoa_id}
                    disabled={reason !== null}
                  >
                    {m.nome}
                    {reason ? ` — ${reason}` : ""}
                  </option>
                );
              })}
            </select>
          </div>

          <div className="field">
            <label>Membros que vão para a nova célula</label>
            <div className="check-list">
              {transferable.map((m) => {
                const isLeader = m.pessoa_id === novoLiderId;
                const checked = isLeader || selected.has(m.pessoa_id);
                return (
                  <label key={m.pessoa_id} className="check-row">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy || isLeader}
                      onChange={() => toggle(m.pessoa_id)}
                    />
                    <span>
                      {m.nome}
                      {isLeader ? " (novo líder)" : ""}
                    </span>
                  </label>
                );
              })}
              {transferable.length === 0 ? (
                <p className="muted-note">Nenhum membro ativo para transferir.</p>
              ) : null}
            </div>
          </div>

          <div className="field">
            <label htmlFor="mult-desc">Descendência (opcional)</label>
            <input
              id="mult-desc"
              type="text"
              value={descendencia}
              onChange={(e) => setDescendencia(e.target.value)}
              disabled={busy}
              maxLength={120}
              placeholder="Ex.: G12 Norte"
            />
          </div>

          <div className="modal-foot">
            <DsButton variant="tertiary" onClick={onClose} disabled={busy}>
              Cancelar
            </DsButton>
            <DsButton type="submit" loading={busy}>
              <Icon name="send" />
              <span>{busy ? "Enviando…" : request ? "Reenviar solicitação" : "Enviar solicitação"}</span>
            </DsButton>
          </div>
        </form>
      </>
    </DsDialog>
  );
}
