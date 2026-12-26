"use client";

/**
 * US-14 — minhas solicitações (líder). Lista as solicitações do próprio líder com
 * status, o que foi pedido e a observação da Central (quando houver). Ações do autor:
 *   • Reenviar — apenas em 'ajuste_solicitado': abre o formulário do pedido com o que
 *     foi proposto e a observação da Central, para corrigir e mandar de novo;
 *   • Cancelar — em 'aguardando' ou 'ajuste_solicitado' (toast "Solicitação cancelada.").
 * O pastor e o administrador recebem os pedidos da igreja toda: para eles, as ações
 * só aparecem nos que eles mesmos fizeram.
 * Auto-carrega e recarrega quando `reloadToken` muda (ex.: após criar solicitação).
 * Estados: loading (skeleton) · empty · erro (retry).
 */
import { useCallback, useEffect, useState } from "react";

import { AberturaForm } from "../enviar/AberturaForm";
import { NomeacaoForm } from "../enviar/NomeacaoForm";
import { Button } from "@/components/ui/Button";
import { StatusPill, type PillTone } from "@/components/dashboard/StatusPill";
import { Icon } from "@/lib/icons";
import { useAuth } from "@/lib/auth-context";
import { ApiError, fetchTeamLookup } from "@/lib/dashboard-api";
import { isHidden } from "@/lib/hidden-features";
import { proposalRows, requestTypeLabel } from "@/lib/cell-request-view";
import { listRequests, cancelRequest, type CellRequest } from "@/lib/cell-requests-api";
import { getCellMembers, type CellMember } from "@/lib/cells-api";
import { formatPublishedAt } from "./format";
import { MultiplicationRequestModal } from "./MultiplicationRequestModal";
import { SensitiveFieldRequestModal, isSensitiveType } from "./SensitiveFieldRequestModal";
import type { FlashToast } from "./types";

const STATUS_META: Record<string, { label: string; tone: PillTone }> = {
  aguardando: { label: "Aguardando", tone: "warn" },
  ajuste_solicitado: { label: "Ajuste solicitado", tone: "accent" },
  aprovada: { label: "Aprovada", tone: "ok" },
  rejeitada: { label: "Rejeitada", tone: "danger" },
  cancelada: { label: "Cancelada", tone: "muted" },
};

const OPEN_STATES = new Set(["aguardando", "ajuste_solicitado"]);

/** Há formulário à mostra para refazer este pedido? Sem ele, o Reenviar não aparece. */
function hasForm(tipo: string): boolean {
  if (tipo === "nomear_lider") return !isHidden("pedidoNomearLider");
  if (tipo === "abrir_celula") return !isHidden("pedidoAbrirCelula");
  // Transferir e remover membro ficam de fora: são da Central, e o servidor recusa o reenvio.
  return tipo === "multiplicacao" || isSensitiveType(tipo);
}

/** Pedidos que citam gente da célula: o formulário precisa da lista de membros de hoje. */
const NEEDS_MEMBERS = new Set(["alterar_anfitriao", "alterar_auxiliar", "multiplicacao"]);

function statusMeta(status: string): { label: string; tone: PillTone } {
  return STATUS_META[status] ?? { label: status, tone: "muted" };
}

export function MyRequestsList({
  token,
  reloadToken,
  onToast,
}: {
  token: string;
  reloadToken: number;
  onToast: FlashToast;
}) {
  const { user } = useAuth();
  const userId = user?.appUserId;
  const seesAll = user?.roles.some((role) => role === "admin" || role === "pastor") ?? false;
  /** Pessoa ligada à conta, para achar os próprios pedidos entre os da igreja toda. */
  const [ownId, setOwnId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ request: CellRequest; members: CellMember[] } | null>(null);
  const [items, setItems] = useState<CellRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<"cancel" | "open" | null>(null);

  const load = useCallback(
    async (mode: "initial" | "reload") => {
      if (mode === "initial") setLoading(true);
      setError(null);
      const [page, team] = await Promise.allSettled([
        listRequests(token),
        seesAll ? fetchTeamLookup(token) : null,
      ]);
      if (team.status === "fulfilled") {
        setOwnId(team.value?.items.find((member) => member.usuarioId === userId)?.pessoaId ?? null);
      } else {
        setOwnId(null);
        setError("Não foi possível conferir quais solicitações são suas.");
      }
      if (page.status === "fulfilled") {
        setItems(page.value.items);
        setLoaded(true);
      } else {
        const err: unknown = page.reason;
        setError(
          err instanceof ApiError ? err.message : "Não foi possível carregar as solicitações.",
        );
      }
      setLoading(false);
    },
    [token, seesAll, userId],
  );

  useEffect(() => {
    void load(reloadToken === 0 ? "initial" : "reload");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, reloadToken]);

  async function cancel(req: CellRequest) {
    if (pendingId) return;
    setPendingId(req.id);
    setPendingAction("cancel");
    try {
      await cancelRequest(token, req.id);
      onToast({ kind: "ok", text: "Solicitação cancelada." });
      await load("reload");
    } catch (err) {
      const text =
        err instanceof ApiError ? err.message : "Não foi possível cancelar a solicitação.";
      onToast({ kind: "err", text });
    } finally {
      setPendingId(null);
      setPendingAction(null);
    }
  }

  async function openForm(req: CellRequest) {
    if (pendingId) return;
    setPendingId(req.id);
    setPendingAction("open");
    try {
      const members =
        NEEDS_MEMBERS.has(req.tipo) && req.celula_id
          ? (await getCellMembers(token, req.celula_id)).members.filter((m) => m.ativo)
          : [];
      setEditing({ request: req, members });
    } catch (err) {
      const text = err instanceof ApiError ? err.message : "Não foi possível abrir a solicitação.";
      onToast({ kind: "err", text });
    } finally {
      setPendingId(null);
      setPendingAction(null);
    }
  }

  /** Recarrega mesmo sem envio: a Central pode ter decidido o pedido com a janela aberta. */
  function closeForm() {
    setEditing(null);
    void load("reload");
  }

  function renderForm() {
    if (!editing) return null;
    const { request, members } = editing;
    if (request.tipo === "abrir_celula") return <AberturaForm key={request.id} token={token} request={request} onCreated={closeForm} />;
    if (request.tipo === "nomear_lider") return <NomeacaoForm key={request.id} token={token} request={request} onCreated={closeForm} />;
    const modal = {
      token,
      cellId: request.celula_id ?? "",
      members,
      request,
      onClose: closeForm,
      onToast,
      onCreated: () => {},
    };
    if (request.tipo === "multiplicacao") return <MultiplicationRequestModal {...modal} />;
    return isSensitiveType(request.tipo) ? <SensitiveFieldRequestModal {...modal} tipo={request.tipo} /> : null;
  }

  const showSkeleton = loading && !loaded;
  const requesterKeys = new Set(
    items.map((r) => r.solicitante_id ?? r.solicitante_nome?.trim()).filter(Boolean),
  );
  const cellKeys = new Set(
    items.map((r) => r.celula_id ?? r.celula_nome?.trim()).filter(Boolean),
  );
  const hasForeignRequest =
    seesAll &&
    ownId !== null &&
    items.some((r) => r.solicitante_id !== null && r.solicitante_id !== ownId);
  const showOrigin = seesAll && (requesterKeys.size > 1 || cellKeys.size > 1 || hasForeignRequest);

  return (
    <section className="card" aria-label="Minhas solicitações">
      <div className="panel-title">
        <Icon name="document" /> Minhas solicitações
        {items.length ? <span className="count">· {items.length}</span> : null}
      </div>

      {renderForm()}
      {error ? (
        <div className="error-banner" role="alert">
          <Icon name="alert" />
          <span>{error}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void load("initial")}
            disabled={loading}
          >
            Tentar novamente
          </button>
        </div>
      ) : null}

      {showSkeleton ? (
        <div className="section-body">
          {Array.from({ length: 2 }).map((_, i) => (
            <div className="sk-line sk-lg" key={i} style={{ marginBottom: "var(--s3)" }} />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="empty-state" style={{ padding: "var(--s6)" }}>
          <Icon name="document" />
          <p>
            <strong>Nenhuma solicitação enviada.</strong>
          </p>
        </div>
      ) : (
        <div>
          {items.map((req) => {
            const meta = statusMeta(req.status);
            const isMine = !seesAll || (ownId !== null && req.solicitante_id === ownId);
            const canCancel = isMine && OPEN_STATES.has(req.status);
            const canResubmit = isMine && req.status === "ajuste_solicitado" && hasForm(req.tipo);
            const rowBusy = pendingId === req.id;
            // O servidor que ainda não manda os nomes não manda este campo: a lista fica como era.
            const proposal = req.nomes_citados ? proposalRows(req) : [];
            const origin = showOrigin
              ? [
                  req.celula_nome?.trim() || null,
                  req.solicitante_nome?.trim() ? `Pedido por ${req.solicitante_nome.trim()}` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : "";
            return (
              <div className="req-item" key={req.id}>
                <div className="req-head notice-head">
                  <span className="req-type notice-title">{requestTypeLabel(req.tipo)}</span>
                  <StatusPill tone={meta.tone}>{meta.label}</StatusPill>
                </div>
                {origin ? <div className="req-origin notice-time">{origin}</div> : null}
                {req.created_at ? (
                  <div className="req-time notice-time">{formatPublishedAt(req.created_at)}</div>
                ) : null}
                {proposal.length ? (
                  <p className="notice-body">{proposal.map(({ label, after }) => `${label}: ${after}`).join(" · ")}</p>
                ) : null}
                {req.observacao_central ? (
                  <div className="req-obs notice-head notice-body">
                    <Icon name="info" />
                    <span>{req.observacao_central}</span>
                  </div>
                ) : null}
                {canCancel || canResubmit ? (
                  <div className="req-actions meeting-actions">
                    {canResubmit ? (
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => void openForm(req)}
                        // Sem `loading`, que desabilita o botão: ele precisa continuar com o
                        // foco para recebê-lo de volta quando a janela fechar.
                        aria-busy={(rowBusy && pendingAction === "open") || undefined}
                        disabled={pendingId !== null && !rowBusy}
                      >
                        <Icon name="refresh" />
                        <span>{rowBusy && pendingAction === "open" ? "Abrindo…" : "Reenviar"}</span>
                      </Button>
                    ) : null}
                    {canCancel ? (
                      <Button
                        variant="default"
                        size="sm"
                        onClick={() => void cancel(req)}
                        loading={rowBusy && pendingAction === "cancel"}
                        loadingText="Cancelando…"
                        disabled={pendingId !== null && !rowBusy}
                      >
                        <Icon name="close" />
                        <span>Cancelar</span>
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
