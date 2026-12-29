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
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { AberturaForm } from "../enviar/AberturaForm";
import { NomeacaoForm } from "../enviar/NomeacaoForm";
import { Button } from "@/components/ui/Button";
import { StatusPill, type PillTone } from "@/components/dashboard/StatusPill";
import { Icon } from "@/lib/icons";
import { SessionExpiredError } from "@/lib/api";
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
import { useRequestFormScope } from "./useRequestFormScope";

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

type MyRequestsListProps = {
  token: string | null;
  reloadToken: number;
  editorContext?: string;
  onToast: FlashToast;
};

export function MyRequestsList({ token, ...props }: MyRequestsListProps) {
  const { user, expireSession } = useAuth();
  if (!token || !user) return null;

  const seesAll = user.roles.some((role) => role === "admin" || role === "pastor");
  // A consulta usa a identidade e o alcance da lista, não a célula do editor.
  const historyContext = JSON.stringify([user.appUserId, user.churchId, seesAll]);
  return <MyRequestsHistory key={historyContext} {...props}
    token={token} userId={user.appUserId} seesAll={seesAll} onExpired={expireSession} />;
}

function MyRequestsHistory({
  token,
  reloadToken,
  editorContext,
  onToast,
  userId,
  seesAll,
  onExpired,
}: MyRequestsListProps & { token: string; userId: string; seesAll: boolean; onExpired: () => void }) {
  /** Pessoa ligada à conta, para achar os próprios pedidos entre os da igreja toda. */
  const [ownId, setOwnId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{
    request: CellRequest;
    members: CellMember[];
    context?: string;
    authorization: number;
  } | null>(null);
  const [items, setItems] = useState<CellRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<{ id: string; action: "cancel" | "open"; context?: string } | null>(null);
  const pendingId = pending?.id ?? null;
  const pendingAction = pending?.action;
  const scope = useRequestFormScope(editorContext);
  // Uma recusa da lista invalida também o trabalho que abriu o editor.
  const editorAuthorization = useRequestFormScope(undefined);
  if (editing?.context !== undefined && editing.context !== editorContext) setEditing(null);
  if (pending?.context !== undefined && pending.context !== editorContext) setPending(null);

  const expire = useRef(onExpired);
  useLayoutEffect(() => { expire.current = onExpired; }, [onExpired]);

  const read = useRef({ active: false, revision: 0 });
  const load = useCallback(
    async (mode: "initial" | "reload") => {
      if (!read.current.active) return;
      const revision = ++read.current.revision;
      const isCurrent = () => read.current.revision === revision;
      if (mode === "initial") setLoading(true);
      setError(null);

      try {
        const [page, [team]] = await Promise.all([
          listRequests(token),
          Promise.allSettled([seesAll ? fetchTeamLookup(token) : null]),
        ]);
        if (!isCurrent()) return;
        if (team.status === "fulfilled") {
          setOwnId(team.value?.items.find((member) => member.usuarioId === userId)?.pessoaId ?? null);
        } else {
          setOwnId(null);
          setError("Não foi possível conferir quais solicitações são suas.");
        }
        setItems(page.items);
        setLoaded(true);
      } catch (err) {
        if (!isCurrent()) return;
        const expired = err instanceof SessionExpiredError;
        if (expired || (err instanceof ApiError && err.status === 403)) {
          editorAuthorization.current += 1;
          setItems([]);
          setOwnId(null);
          setLoaded(false);
          setEditing(null);
          setPending(null);
        }
        setError(expired || err instanceof ApiError
          ? err.message : "Não foi possível carregar as solicitações.");
        if (expired) expire.current();
      } finally {
        if (isCurrent()) setLoading(false);
      }
    },
    [token, seesAll, userId, editorAuthorization],
  );

  const latestLoad = useRef(load);
  // Invalida a leitura anterior no commit da troca de token ou da recarga,
  // antes do efeito que inicia o novo GET.
  useLayoutEffect(() => {
    latestLoad.current = load;
    const lifecycle = read.current;
    lifecycle.active = true;
    return () => {
      lifecycle.active = false;
      lifecycle.revision += 1;
    };
  }, [load, reloadToken]);

  useEffect(() => {
    void load(reloadToken === 0 ? "initial" : "reload");
  }, [load, reloadToken]);

  async function cancel(req: CellRequest) {
    if (pendingId) return;
    setPending({ id: req.id, action: "cancel" });
    try {
      await cancelRequest(token, req.id);
      onToast({ kind: "ok", text: "Solicitação cancelada." });
      await latestLoad.current("reload");
    } catch (err) {
      const text =
        err instanceof ApiError ? err.message : "Não foi possível cancelar a solicitação.";
      onToast({ kind: "err", text });
    } finally {
      setPending(null);
    }
  }

  async function openForm(req: CellRequest) {
    if (pendingId) return;
    const context = isSensitiveType(req.tipo) || req.tipo === "multiplicacao" ? editorContext : undefined;
    const generation = scope.current;
    const authorization = editorAuthorization.current;
    const canOpen = () => editorAuthorization.current === authorization
      && (context === undefined || scope.current === generation);
    setPending({ id: req.id, action: "open", context });
    try {
      const members =
        NEEDS_MEMBERS.has(req.tipo) && req.celula_id
          ? (await getCellMembers(token, req.celula_id)).members.filter((m) => m.ativo)
          : [];
      if (canOpen()) setEditing({ request: req, members, context, authorization });
    } catch (err) {
      if (!canOpen()) return;
      const text = err instanceof ApiError ? err.message : "Não foi possível abrir a solicitação.";
      onToast({ kind: "err", text });
    } finally {
      if (canOpen()) setPending(null);
    }
  }

  function renderForm() {
    if (!editing) return null;
    const { request, members, authorization } = editing;
    const isAuthorized = () => editorAuthorization.current === authorization;

    // Recarrega mesmo sem envio se a janela ainda pertence ao acesso vigente.
    function closeForm() {
      if (!isAuthorized()) return;
      setEditing(null);
      void latestLoad.current("reload");
    }
    if (request.tipo === "abrir_celula") return <AberturaForm key={request.id} token={token} request={request} onCreated={closeForm} />;
    if (request.tipo === "nomear_lider") return <NomeacaoForm key={request.id} token={token} request={request} onCreated={closeForm} />;
    const modal = {
      token,
      cellId: request.celula_id ?? "",
      members,
      request,
      editorContext: editing.context,
      onClose: closeForm,
      onToast: (notice: Parameters<FlashToast>[0]) => {
        if (isAuthorized()) onToast(notice);
      },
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
      ) : items.length === 0 ? error ? null : (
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
