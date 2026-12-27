"use client";

import "@/components/config/administration-ux-v2.css";

/**
 * Página dedicada de uma igreja no console master (tela cheia, não mais modal).
 * Abas: Dashboard (visão + ações), Agente (config do agente da igreja), Admins
 * (owner) e Governança quando o backend habilita o fluxo draft-only. A chave de
 * LLM aparece só como STATUS (quem cadastra é a própria igreja, no painel dela).
 * Substitui o antigo IgrejaDetailModal.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { Button } from "@/components/ui/Button";
import {
  addIgrejaAdmin,
  AdminAuthError,
  AdminSessionExpiredError,
  aprovarIgreja,
  deleteIgreja,
  fetchIgrejaAdmins,
  fetchIgrejaAgente,
  fetchIgrejaAgenteRequests,
  fetchIgrejaConsentGovernance,
  fetchIgrejaDetail,
  fetchOrquestrador,
  removeIgrejaAdmin,
  resendAdminInvite,
  resetIgrejaAgente,
  resolveAgenteRequest,
  saveIgrejaAgente,
  setIgrejaDono,
  updateIgreja,
  type AdminAgente,
  type AdminAgenteRequest,
  type AdminConsentGovernanceState,
  type AdminIgreja,
  type AdminIgrejaAdmin,
  type AdminIgrejaDetail,
  type UpdateIgrejaInput,
} from "@/lib/admin-api";
import { formatAiCostUsd } from "@/lib/ai-cost";

import type { PlanoOption } from "./CreateIgrejaModal";
import { ConsentGovernanceDraftTab } from "./ConsentGovernanceDraftTab";
import { EditIgrejaModal } from "./EditIgrejaModal";

const STATUS_LABEL: Record<string, string> = {
  ativa: "Ativa",
  suspensa: "Suspensa",
  aguardando_aprovacao: "Aguardando aprovação",
  inadimplente: "Inadimplente",
};

const REQUEST_STATUS_LABEL: Record<string, string> = {
  pendente: "Pendente",
  atendida: "Atendida",
  recusada: "Recusada",
};
const PLANO_LABEL: Record<string, string> = {
  ate_100: "Até 100",
  "101_200": "101–200",
  acima_201: "201+",
};
const CRED_LABEL: Record<string, string> = {
  active: "Credencial de IA ativa",
  invalid: "Chave de IA inválida",
  none: "Sem chave de IA",
};

const brl = (v: number) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const num = (v: number) => v.toLocaleString("pt-BR");

type Tab = "dashboard" | "agente" | "admins" | "governanca";

type GovernanceLoadState =
  | { kind: "loading" }
  | { kind: "disabled" }
  | { kind: "enabled"; state: AdminConsentGovernanceState }
  | { kind: "forbidden" }
  | { kind: "error" };

export interface ChurchPageProps {
  igreja: AdminIgreja;
  token: string;
  planos?: PlanoOption[];
  onBack: () => void;
  onExpired: () => void;
  /** Algo mudou (editar/aprovar) — o console recarrega a lista. */
  onChanged: () => void;
  /** A igreja foi excluída — voltar para a lista. */
  onDeleted: () => void;
}

export function ChurchPage({
  igreja: initial,
  token,
  planos,
  onBack,
  onExpired,
  onChanged,
  onDeleted,
}: ChurchPageProps) {
  const [igreja, setIgreja] = useState<AdminIgreja>(initial);
  const [tab, setTab] = useState<Tab>("dashboard");
  const [detail, setDetail] = useState<AdminIgrejaDetail | null>(null);
  const [admins, setAdmins] = useState<AdminIgrejaAdmin[] | null>(null);
  const [agente, setAgente] = useState<AdminAgente | null>(null);
  const [governanceLoad, setGovernanceLoad] =
    useState<GovernanceLoadState>({ kind: "loading" });
  const governanceRequestSequence = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editOpen, setEditOpen] = useState(false);

  const handleErr = useCallback(
    (err: unknown, fallback: string): string | null => {
      if (err instanceof AdminSessionExpiredError) {
        onExpired();
        return null;
      }
      return err instanceof Error ? err.message : fallback;
    },
    [onExpired],
  );

  const loadAll = useCallback(async () => {
    setError(null);
    try {
      // Agent status enriches the overview, but never holds its primary detail.
      void fetchIgrejaAgente(token, igreja.id).then(setAgente).catch(err => handleErr(err, "Não foi possível carregar o agente."));
      const d = await fetchIgrejaDetail(token, igreja.id);
      setDetail(d);
    } catch (err) {
      const m = handleErr(err, "Não foi possível carregar a igreja.");
      if (m) setError(m);
    }
  }, [token, igreja.id, handleErr]);

  const loadGovernance = useCallback(async () => {
    const requestSequence = ++governanceRequestSequence.current;
    setGovernanceLoad({ kind: "loading" });
    try {
      const state = await fetchIgrejaConsentGovernance(token, igreja.id);
      if (requestSequence !== governanceRequestSequence.current) return;
      setGovernanceLoad(state.enabled ? { kind: "enabled", state } : { kind: "disabled" });
    } catch (err) {
      if (requestSequence !== governanceRequestSequence.current) return;
      if (err instanceof AdminSessionExpiredError) {
        onExpired();
        return;
      }
      setGovernanceLoad(
        err instanceof AdminAuthError && err.kind === "forbidden"
          ? { kind: "forbidden" }
          : { kind: "error" },
      );
    }
  }, [token, igreja.id, onExpired]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    void loadGovernance();
    return () => {
      governanceRequestSequence.current += 1;
    };
  }, [loadGovernance]);

  const governance =
    governanceLoad.kind === "enabled" ? governanceLoad.state : null;

  useEffect(() => {
    if (tab === "governanca" && !governance?.enabled) setTab("dashboard");
  }, [governance, tab]);

  useEffect(() => {
    if (tab !== "admins") return;
    let active = true;
    void fetchIgrejaAdmins(token, igreja.id).then(value => { if (active) setAdmins(value); }).catch(err => { if (active) { const message = handleErr(err, "Não foi possível carregar os administradores."); if (message) setError(message); } });
    return () => { active = false; };
  }, [tab, token, igreja.id, handleErr]);

  const reloadAdmins = useCallback(() => {
    fetchIgrejaAdmins(token, igreja.id)
      .then(setAdmins)
      .catch(() => {
        /* mantém a lista atual */
      });
  }, [token, igreja.id]);

  const pending = igreja.status === "aguardando_aprovacao";
  const visibleTabs: Tab[] = [
    "dashboard",
    "agente",
    "admins",
    ...(governance?.enabled ? (["governanca"] as const) : []),
  ];

  const handleTabKey = (event: ReactKeyboardEvent<HTMLButtonElement>, current: Tab) => {
    const currentIndex = visibleTabs.indexOf(current);
    let targetIndex: number | null = null;
    if (event.key === "ArrowRight") targetIndex = (currentIndex + 1) % visibleTabs.length;
    if (event.key === "ArrowLeft") {
      targetIndex = (currentIndex - 1 + visibleTabs.length) % visibleTabs.length;
    }
    if (event.key === "Home") targetIndex = 0;
    if (event.key === "End") targetIndex = visibleTabs.length - 1;
    if (targetIndex === null) return;
    event.preventDefault();
    const target = visibleTabs[targetIndex];
    if (!target) return;
    setTab(target);
    document.getElementById(`church-tab-${target}`)?.focus();
  };

  const submitEdit = async (input: UpdateIgrejaInput) => {
    setBusy(true);
    setError(null);
    try {
      const updated = await updateIgreja(token, igreja.id, input);
      setIgreja(updated);
      setEditOpen(false);
      onChanged();
      await loadAll();
    } catch (err) {
      const m = handleErr(err, "Não foi possível atualizar.");
      if (m) setError(m);
    } finally {
      setBusy(false);
    }
  };

  const submitDelete = async () => {
    setBusy(true);
    setError(null);
    try {
      await deleteIgreja(token, igreja.id);
      onChanged();
      onDeleted();
    } catch (err) {
      const m = handleErr(err, "Não foi possível excluir.");
      if (m) setError(m);
    } finally {
      setBusy(false);
    }
  };

  const submitAprovar = async () => {
    setBusy(true);
    setError(null);
    try {
      const updated = await aprovarIgreja(token, igreja.id);
      setIgreja(updated);
      onChanged();
      await loadAll();
    } catch (err) {
      const m = handleErr(err, "Não foi possível aprovar.");
      if (m) setError(m);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="administration-ux platform-church">
      <button type="button" className="btn btn-sm btn-ghost" onClick={onBack}>
        ← Voltar
      </button>

      <header className="platform-target" style={{ margin: "var(--s3) 0 var(--s4)" }}>
        <p className="sub">Igreja selecionada · Console da Plataforma</p>
        <h1 style={{ margin: 0 }}>{igreja.nome}</h1>
        <p className="sub" style={{ margin: 0, color: "var(--muted)" }}>
          {STATUS_LABEL[igreja.status] ?? igreja.status}
          {igreja.plano ? ` · ${PLANO_LABEL[igreja.plano] ?? igreja.plano}` : ""}
        </p>
      </header>

      {error ? (
        <div className="error-banner" role="alert" style={{ marginBottom: "var(--s3)" }}>
          <span>{error}</span>
        </div>
      ) : null}

      {governanceLoad.kind === "forbidden" || governanceLoad.kind === "error" ? (
        <div
          className="error-banner"
          role="alert"
          style={{ marginBottom: "var(--s3)", flexWrap: "wrap" }}
        >
          <span>
            {governanceLoad.kind === "forbidden"
              ? "Acesso à governança desta igreja foi negado."
              : "A governança está temporariamente indisponível."}
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void loadGovernance()}
          >
            Tentar novamente
          </Button>
        </div>
      ) : null}

      <div
        className="tabs"
        role="tablist"
        aria-label="Seções da igreja"
        style={{ marginBottom: "var(--s4)" }}
      >
        {visibleTabs.map((t) => (
          <button
            key={t}
            id={`church-tab-${t}`}
            type="button"
            role="tab"
            aria-selected={tab === t}
            aria-controls={`church-panel-${t}`}
            tabIndex={tab === t ? 0 : -1}
            className={`tab${tab === t ? " active" : ""}`}
            onClick={() => setTab(t)}
            onKeyDown={(event) => handleTabKey(event, t)}
          >
            {t === "dashboard"
              ? "Dashboard"
              : t === "agente"
                ? "Agente"
                : t === "admins"
                  ? "Admins"
                  : "Governança"}
          </button>
        ))}
      </div>

      {tab === "dashboard" ? (
        <div
          id="church-panel-dashboard"
          role="tabpanel"
          aria-labelledby="church-tab-dashboard"
        >
          <DashboardTab
            igreja={igreja}
            detail={detail}
            agente={agente}
            pending={pending}
            busy={busy}
            onEdit={() => setEditOpen(true)}
            onApprove={submitAprovar}
          />
        </div>
      ) : null}

      {tab === "agente" ? (
        <div
          id="church-panel-agente"
          role="tabpanel"
          aria-labelledby="church-tab-agente"
        >
          <AgenteTab
            token={token}
            igrejaId={igreja.id}
            agente={agente}
            onExpired={onExpired}
            onSaved={(a) => setAgente(a)}
          />
        </div>
      ) : null}

      {tab === "admins" ? (
        <div
          id="church-panel-admins"
          role="tabpanel"
          aria-labelledby="church-tab-admins"
        >
          <AdminsTab
            token={token}
            igrejaId={igreja.id}
            admins={admins}
            onReload={reloadAdmins}
            onExpired={onExpired}
          />
        </div>
      ) : null}

      {tab === "governanca" && governance?.enabled ? (
        <div
          id="church-panel-governanca"
          role="tabpanel"
          aria-labelledby="church-tab-governanca"
        >
          <ConsentGovernanceDraftTab
            token={token}
            igrejaId={igreja.id}
            initialState={governance}
            onExpired={onExpired}
            onStateChange={(state) =>
              setGovernanceLoad(
                state.enabled ? { kind: "enabled", state } : { kind: "disabled" },
              )
            }
          />
        </div>
      ) : null}

      {editOpen ? (
        <EditIgrejaModal
          igreja={igreja}
          busy={busy}
          error={null}
          planos={planos}
          onClose={() => setEditOpen(false)}
          onSubmit={submitEdit}
          onDelete={submitDelete}
        />
      ) : null}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="card" style={{ padding: "var(--s3)" }}>
      <div className="sub" style={{ color: "var(--muted)" }}>
        {label}
      </div>
      <div style={{ fontWeight: 700, fontSize: "1.1rem" }}>{value}</div>
    </div>
  );
}

function DashboardTab({
  igreja,
  detail,
  agente,
  pending,
  busy,
  onEdit,
  onApprove,
}: {
  igreja: AdminIgreja;
  detail: AdminIgrejaDetail | null;
  agente: AdminAgente | null;
  pending: boolean;
  busy: boolean;
  onEdit: () => void;
  onApprove: () => void;
}) {
  return (
    <>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
          gap: "var(--s3)",
          marginBottom: "var(--s4)",
        }}
      >
        <Stat label="Membros (painel)" value={detail ? num(detail.membros) : "…"} />
        <Stat label="Pessoas" value={detail ? num(detail.pessoas) : "…"} />
        <Stat label="Células" value={detail ? num(detail.celulas) : "…"} />
        <Stat
          label="Mensalidade"
          value={detail?.mensalidade != null ? brl(detail.mensalidade) : "—"}
        />
        <Stat
          label="Setup inicial"
          value={detail ? brl(detail.setupFeeAplicavel) : "…"}
        />
        <Stat label="Custo de IA" value={detail ? formatAiCostUsd(detail.custoIa) : "…"} />
        <Stat
          label="Chave de IA"
          value={agente ? CRED_LABEL[agente.credencialStatus] ?? "—" : "…"}
        />
      </div>

      {detail?.assinatura ? (
        <div className="card card-pad" style={{ marginBottom: "var(--s4)" }}>
          <div style={{ fontWeight: 600, marginBottom: "var(--s2)" }}>Assinatura</div>
          <div className="sub" style={{ color: "var(--muted)" }}>
            Plano {detail.assinatura.plano ?? "—"} · {detail.assinatura.status ?? "—"} ·
            próxima cobrança {detail.assinatura.proximaCobranca ?? "—"} · setup{" "}
            {detail.assinatura.setupPago ? "pago" : "pendente"}
          </div>
        </div>
      ) : null}

      <div style={{ display: "flex", gap: "var(--s2)", flexWrap: "wrap" }}>
        <Button variant={pending ? "ghost" : "primary"} size="sm" onClick={onEdit} disabled={busy}>
          Editar dados
        </Button>
        {pending ? (
          <Button
            variant="primary"
            size="sm"
            onClick={onApprove}
            loading={busy}
            loadingText="Aprovando…"
          >
            Aprovar igreja
          </Button>
        ) : null}
      </div>
      <p className="sub" style={{ color: "var(--muted)", marginTop: "var(--s2)" }}>
        A chave de LLM ({igreja.nome}) é cadastrada pela própria igreja no painel dela.
      </p>
    </>
  );
}

function AgenteTab({
  token,
  igrejaId,
  agente,
  onExpired,
  onSaved,
}: {
  token: string;
  igrejaId: string;
  agente: AdminAgente | null;
  onExpired: () => void;
  onSaved: (a: AdminAgente) => void;
}) {
  const [nome, setNome] = useState(agente?.nome ?? "");
  const [tom, setTom] = useState(agente?.tom ?? "");
  const [comportamento, setComportamento] = useState(agente?.comportamento ?? "");
  const [ativo, setAtivo] = useState(agente?.ativo ?? false);
  const [busy, setBusy] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const credStatus = agente?.credencialStatus ?? "none";

  // ── Fila de requisição admin → master ───────────────────────────────────
  const [requests, setRequests] = useState<AdminAgenteRequest[]>([]);
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const list = await fetchIgrejaAgenteRequests(token, igrejaId);
        if (alive) setRequests(list);
      } catch {
        // Falha de leitura não trava a aba de config.
      }
    })();
    return () => {
      alive = false;
    };
  }, [token, igrejaId]);

  const resolver = async (req: AdminAgenteRequest, status: "atendida" | "recusada") => {
    if (resolvingId) return;
    const resposta = window.prompt(
      status === "atendida"
        ? "Resposta ao solicitante (opcional) — descreva o ajuste feito:"
        : "Motivo da recusa (opcional):",
      "",
    );
    if (resposta === null) return; // cancelou
    setResolvingId(req.id);
    setErr(null);
    try {
      const updated = await resolveAgenteRequest(token, req.id, {
        status,
        resposta: resposta.trim() || null,
      });
      // O endpoint não devolve o solicitante; preservamos o da linha original.
      setRequests((prev) =>
        prev.map((r) =>
          r.id === req.id
            ? { ...updated, solicitanteNome: r.solicitanteNome, solicitanteEmail: r.solicitanteEmail }
            : r,
        ),
      );
    } catch (e) {
      if (e instanceof AdminSessionExpiredError) {
        onExpired();
        return;
      }
      setErr(e instanceof Error ? e.message : "Não foi possível resolver a requisição.");
    } finally {
      setResolvingId(null);
    }
  };

  const restaurarPadrao = async () => {
    if (
      !window.confirm(
        "Restaurar o agente desta igreja para o modelo padrão do orquestrador? " +
          "O comportamento atual será substituído (o estado ligado/desligado é mantido).",
      )
    ) {
      return;
    }
    setResetting(true);
    setErr(null);
    try {
      const saved = await resetIgrejaAgente(token, igrejaId);
      setNome(saved.nome ?? "");
      setTom(saved.tom ?? "");
      setComportamento(saved.comportamento ?? "");
      setAtivo(saved.ativo);
      onSaved(saved);
    } catch (e) {
      if (e instanceof AdminSessionExpiredError) {
        onExpired();
        return;
      }
      setErr(e instanceof Error ? e.message : "Não foi possível restaurar o agente.");
    } finally {
      setResetting(false);
    }
  };

  const usarPadrao = async () => {
    try {
      const o = await fetchOrquestrador(token);
      setNome(o.nome ?? "");
      setTom(o.tom ?? "");
      setComportamento(o.comportamento ?? "");
      setErr(null);
    } catch (e) {
      if (e instanceof AdminSessionExpiredError) {
        onExpired();
        return;
      }
      setErr("Não foi possível carregar o modelo padrão.");
    }
  };

  const save = async () => {
    if (!comportamento.trim()) {
      setErr("Descreva o comportamento do agente.");
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const saved = await saveIgrejaAgente(token, igrejaId, {
        comportamento: comportamento.trim(),
        nome: nome.trim() || null,
        tom: tom.trim() || null,
        ativo,
      });
      onSaved(saved);
    } catch (e) {
      if (e instanceof AdminSessionExpiredError) {
        onExpired();
        return;
      }
      setErr(e instanceof Error ? e.message : "Não foi possível salvar o agente.");
      setAtivo(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
    <form
      className="card card-pad"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {err ? (
        <div className="error-banner" role="alert" style={{ marginBottom: "var(--s3)" }}>
          <span>{err}</span>
        </div>
      ) : null}
      <h3>Comportamento desta igreja</h3>
      <p className="sub">Revise o comportamento e o estado desejado antes de salvar. A credencial da igreja continua separada desta configuração.</p>
      <div className="field" style={{ marginBottom: "var(--s3)" }}>
        <label htmlFor="cp-nome">Nome do agente</label>
        <input id="cp-nome" value={nome} onChange={(e) => setNome(e.target.value)} placeholder="Ex.: Pastora Ana" />
      </div>
      <div className="field" style={{ marginBottom: "var(--s3)" }}>
        <label htmlFor="cp-tom">Tom de voz</label>
        <input id="cp-tom" value={tom} onChange={(e) => setTom(e.target.value)} placeholder="Ex.: acolhedor e pastoral" />
      </div>
      <div className="field" style={{ marginBottom: "var(--s3)" }}>
        <label htmlFor="cp-comp">Comportamento e instruções</label>
        <textarea
          id="cp-comp"
          rows={7}
          value={comportamento}
          onChange={(e) => setComportamento(e.target.value)}
          placeholder="Como o agente deve se comunicar, o que pode e não pode fazer…"
        />
      </div>
      <label
        style={{
          display: "flex",
          alignItems: "center",
          gap: "var(--s2)",
          opacity: credStatus === "active" ? 1 : 0.6,
          marginBottom: "var(--s2)",
        }}
      >
        <input
          type="checkbox"
          checked={ativo}
          disabled={credStatus !== "active"}
          onChange={(e) => setAtivo(e.target.checked)}
        />
        <span>Agente ativo</span>
      </label>
      <p className="sub" style={{ color: "var(--muted)", marginBottom: "var(--s3)" }}>
        {CRED_LABEL[credStatus]}
        {credStatus !== "active" ? " — a igreja precisa cadastrar a chave de LLM para ligar." : ""}
      </p>
      <div style={{ display: "flex", gap: "var(--s2)" }}>
        <Button type="submit" variant="primary" size="sm" loading={busy} loadingText="Salvando…">
          Salvar agente
        </Button>
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          disabled={busy || resetting}
          onClick={() => void usarPadrao()}
          title="Preenche com o modelo padrão do orquestrador (você revisa e salva)"
        >
          Usar o padrão
        </button>
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          disabled={busy || resetting}
          onClick={() => void restaurarPadrao()}
          title="Restaura já a config para o modelo padrão (mantém ligado/desligado)"
        >
          {resetting ? "Restaurando…" : "Restaurar padrão"}
        </button>
      </div>
    </form>

    {/* ── Requisições do admin desta igreja ──────────────────────────── */}
    <div className="card card-pad" style={{ marginTop: "var(--s4)" }}>
      <div className="panel-title">Requisições de mudança do admin</div>
      {requests.length === 0 ? (
        <p className="sub" style={{ color: "var(--muted)" }}>
          Nenhuma requisição desta igreja.
        </p>
      ) : (
        <table className="data-table">
          <thead>
            <tr>
              <th>Solicitante</th>
              <th>Mensagem</th>
              <th>Status</th>
              <th>Ações</th>
            </tr>
          </thead>
          <tbody>
            {requests.map((r) => (
              <tr key={r.id}>
                <td className="sub">{r.solicitanteNome ?? "—"}</td>
                <td style={{ whiteSpace: "pre-wrap" }}>{r.mensagem}</td>
                <td className="sub">
                  {REQUEST_STATUS_LABEL[r.status]}
                  {r.resposta ? ` — “${r.resposta}”` : ""}
                </td>
                <td>
                  {r.status === "pendente" ? (
                    <div style={{ display: "flex", gap: "var(--s2)" }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={resolvingId !== null}
                        onClick={() => void resolver(r, "atendida")}
                      >
                        Atender
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={resolvingId !== null}
                        onClick={() => void resolver(r, "recusada")}
                      >
                        Recusar
                      </button>
                    </div>
                  ) : (
                    <span className="sub" style={{ color: "var(--muted)" }}>
                      Resolvida
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
    </>
  );
}

function AdminsTab({
  token,
  igrejaId,
  admins,
  onReload,
  onExpired,
}: {
  token: string;
  igrejaId: string;
  admins: AdminIgrejaAdmin[] | null;
  onReload: () => void;
  onExpired: () => void;
}) {
  const [nome, setNome] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // `fn` devolve um aviso quando a ação saiu pela metade (ex.: e-mail não enviado).
  const run = async (fn: () => Promise<string | void>, okMsg: string) => {
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      const warning = await fn();
      if (warning) setErr(warning);
      else setNotice(okMsg);
      onReload();
    } catch (e) {
      if (e instanceof AdminSessionExpiredError) {
        onExpired();
        return;
      }
      setErr(e instanceof Error ? e.message : "Não foi possível concluir.");
    } finally {
      setBusy(false);
    }
  };

  const add = () => {
    if (!nome.trim() || !email.includes("@")) {
      setErr("Informe nome e e-mail válidos.");
      return;
    }
    void run(async () => {
      const { emailEnviado } = await addIgrejaAdmin(token, igrejaId, { nome: nome.trim(), email: email.trim() });
      setNome("");
      setEmail("");
      return emailEnviado
        ? undefined
        : "Acesso criado, mas o envio do e-mail não foi confirmado. Por enquanto, o envio é restrito a endereços liberados. Confira se a pessoa recebeu o convite e, se precisar, reenvie por aqui.";
    }, "Convite enviado.");
  };

  return (
    <div className="card card-pad">
      <div style={{ fontWeight: 600, marginBottom: "var(--s3)" }}>
        Administradores (owner)
      </div>
      {err ? (
        <div className="error-banner" role="alert" style={{ marginBottom: "var(--s2)" }}>
          <span>{err}</span>
        </div>
      ) : null}
      {notice ? (
        <div
          className="error-banner"
          role="status"
          style={{ background: "var(--accent-soft)", color: "var(--accent)", marginBottom: "var(--s2)" }}
        >
          <span>{notice}</span>
        </div>
      ) : null}

      {admins === null ? (
        <p className="sub" style={{ color: "var(--muted)" }}>
          Carregando…
        </p>
      ) : admins.length === 0 ? (
        <p className="sub" style={{ color: "var(--muted)" }}>
          Nenhum administrador.
        </p>
      ) : (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "var(--s2)",
            marginBottom: "var(--s3)",
          }}
        >
          {admins.map((a) => (
            <div
              key={a.id}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "var(--s2)",
                borderBottom: "1px solid var(--border)",
                paddingBottom: "var(--s2)",
              }}
            >
              <div>
                <div style={{ fontWeight: 600, display: "flex", alignItems: "center", gap: "var(--s2)" }}>
                  {a.nome}
                  {a.isDono ? (
                    <span
                      title="Dono (admin principal) — gerencia a Assinatura"
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
                        color: "var(--action-primary)",
                        border: "1px solid var(--action-primary)",
                        borderRadius: 6,
                        padding: "1px 7px",
                      }}
                    >
                      Dono
                    </span>
                  ) : null}
                </div>
                <div className="sub" style={{ color: "var(--muted)" }}>
                  {a.email} · {a.status === "ativo" ? "ativo" : "convite pendente"}
                </div>
              </div>
              <div style={{ display: "flex", gap: "var(--s2)" }}>
                {a.status !== "ativo" ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        async () => {
                          const { emailEnviado } = await resendAdminInvite(token, igrejaId, a.id);
                          return emailEnviado
                            ? undefined
                            : "O acesso continua criado, mas o envio do e-mail não foi confirmado. Por enquanto, o envio é restrito a endereços liberados. Confira se a pessoa recebeu o convite e, se precisar, reenvie por aqui.";
                        },
                        "Convite reenviado.",
                      )
                    }
                  >
                    Reenviar
                  </button>
                ) : null}
                {!a.isDono ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={busy}
                    onClick={() => {
                      if (
                        window.confirm(
                          `Tornar ${a.nome} o dono (admin principal) da igreja? Só o dono gerencia a Assinatura.`,
                        )
                      ) {
                        void run(
                          () => setIgrejaDono(token, igrejaId, a.id).then(() => undefined),
                          "Dono atualizado.",
                        );
                      }
                    }}
                  >
                    Tornar dono
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Remover ${a.nome} como administrador?`)) {
                      void run(
                        () => removeIgrejaAdmin(token, igrejaId, a.id),
                        "Administrador removido.",
                      );
                    }
                  }}
                >
                  Remover
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div style={{ borderTop: "1px solid var(--border)", paddingTop: "var(--s3)" }}>
        <div style={{ fontWeight: 600, marginBottom: "var(--s2)" }}>Convidar admin</div>
        <div className="field" style={{ marginBottom: "var(--s2)" }}>
          <label htmlFor="ad-nome">Nome</label>
          <input
            id="ad-nome"
            value={nome}
            onChange={(e) => setNome(e.target.value)}
            placeholder="Nome do administrador"
          />
        </div>
        <div className="field" style={{ marginBottom: "var(--s2)" }}>
          <label htmlFor="ad-email">E-mail</label>
          <input
            id="ad-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="usuario@example.com"
          />
        </div>
        <Button variant="primary" size="sm" onClick={add} loading={busy} loadingText="Enviando…">
          Convidar
        </Button>
      </div>
    </div>
  );
}
