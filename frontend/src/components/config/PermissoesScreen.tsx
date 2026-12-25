"use client";

import "@/components/config/administration-ux-v2.css";

/**
 * Tela #permissoes — matriz papel × tela (role_permissions / delta-010).
 * Consome api-role-perms (GET/PUT /roles/permissions).
 *
 * role_permissions é a FONTE DE VERDADE do menu/dashboard. Ao salvar, a matriz
 * é publicada no PermissionsContext e o menu (Sidebar) + o gating de rota
 * (AppShell) reagem em TEMPO REAL, sem reload.
 *
 * Regras refletidas na UI (garantidas no backend):
 *  - `admin` tem acesso total e não participa da matriz (não é linha editável);
 *  - `dashboard` é garantido a TODO papel — a coluna é travada (não editável);
 *  - `inbox` (Conversas) fica travada para papéis fora de `INBOX_ROLES` (B3);
 *  - telas Central-only ficam travadas para papéis diferentes de `pastor`;
 *  - abas escondidas não aparecem aqui, mas o que está gravado para elas segue no
 *    rascunho e volta igual ao servidor ao salvar (o PUT troca a matriz inteira).
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { SessionExpiredError } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { ApiError } from "@/lib/dashboard-api";
import { Icon } from "@/lib/icons";
import {
  CENTRAL_ROLE,
  INBOX_SCREEN,
  isCentralOnlyScreen,
  isHiddenScreen,
  isInboxEligibleRole,
  MENU_SCREENS,
  sanitizeInboxPermissions,
  type PermissionMatrix,
} from "@/lib/permissions";
import { usePermissions } from "@/lib/permissions-context";
import { fetchPermissions, savePermissions } from "@/lib/roles-api";
import { ROLE_DEFS, ROLE_ORDER, type Role } from "@/lib/roles";
import { getHashRouteHistoryIndex, registerHashRouteGuard } from "@/lib/use-hash-route";

/** Papéis editáveis (admin tem acesso total, fora da matriz). */
const EDITABLE_ROLES: Array<Exclude<Role, "admin">> = ROLE_ORDER.filter(
  (r): r is Exclude<Role, "admin"> => r !== "admin",
);

/** Rótulos compactos das colunas (portados do artifact travado). */
const SCREEN_LABEL: Record<string, string> = {
  dashboard: "Hoje",
  inbox: "Conversas",
  ganhar: "Ganhar",
  consolidar: "Consolidar",
  "consol-individual": "Consol. Individual",
  "universidade-vida": "UV",
  capacitacao: "Capacitação",
  g12: "G12",
  "central-celula": "Central Célula",
  "minha-celula": "Minha célula",
  enviar: "Enviar",
  calendario: "Agenda",
  comunicados: "Comunicação",
  contatos: "Pessoas",
};

interface Toast {
  kind: "ok" | "err";
  text: string;
}

/** Clona a matriz em estrutura mutável (sets) para edição local. */
function toDraft(matrix: PermissionMatrix): Record<string, Set<string>> {
  const draft: Record<string, Set<string>> = {};
  for (const role of EDITABLE_ROLES) {
    draft[role] = new Set(matrix[role] ?? []);
  }
  return draft;
}

/** Converte o draft de volta para PermissionMatrix (arrays), garantindo A1. */
function fromDraft(draft: Record<string, Set<string>>): PermissionMatrix {
  const matrix: PermissionMatrix = {};
  for (const role of EDITABLE_ROLES) {
    const screens = Array.from(draft[role] ?? []);
    matrix[role] = isInboxEligibleRole(role)
      ? screens
      : screens.filter((screen) => screen !== INBOX_SCREEN);
  }
  return matrix;
}

/** Compara duas matrizes (igualdade de conjuntos por papel). */
function sameMatrix(a: PermissionMatrix, b: PermissionMatrix): boolean {
  for (const role of EDITABLE_ROLES) {
    const sa = new Set(a[role] ?? []);
    const sb = new Set(b[role] ?? []);
    if (sa.size !== sb.size) return false;
    for (const s of sa) if (!sb.has(s)) return false;
  }
  return true;
}

/**
 * Compara a matriz retornada pelo servidor com o rascunho submetido nas telas
 * editáveis (ignorando `dashboard`, que o backend garante automaticamente).
 */
function sameSubmittedPermissions(persisted: PermissionMatrix, submitted: PermissionMatrix): boolean {
  for (const role of EDITABLE_ROLES) {
    const sp = new Set((persisted[role] ?? []).filter((s) => s !== "dashboard"));
    const ss = new Set((submitted[role] ?? []).filter((s) => s !== "dashboard"));
    if (sp.size !== ss.size) return false;
    for (const s of sp) if (!ss.has(s)) return false;
  }
  return true;
}

function isScreenLocked(role: Exclude<Role, "admin">, screen: string): boolean {
  return (
    screen === "dashboard" ||
    (role !== CENTRAL_ROLE && isCentralOnlyScreen(screen)) ||
    (screen === INBOX_SCREEN && !isInboxEligibleRole(role))
  );
}

const INBOX_LOCK_TEXT = "Restrito aos papéis de atendimento";
const UNSAVED_QUESTION = "Há permissões não salvas. Descartar alterações e sair desta tela?";

export function PermissoesScreen() {
  const { token, expireSession } = useAuth();
  const { setMatrix } = usePermissions();
  const visibleScreens = MENU_SCREENS.filter((screen) => !isHiddenScreen(screen));

  const [draft, setDraft] = useState<Record<string, Set<string>>>(() => toDraft({}));
  const [saved, setSaved] = useState<PermissionMatrix>({});
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedRole, setSelectedRole] = useState<Exclude<Role, "admin">>(EDITABLE_ROLES[0] ?? "pastor");
  const lockHintId = useId();
  const desktopInboxHintId = `${lockHintId}-desktop-inbox-lock`;

  const [toast, setToast] = useState<Toast | null>(null);
  const toastTimer = useRef<number | null>(null);
  const flashToast = useCallback((t: Toast) => {
    setToast(t);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3600);
  }, []);
  useEffect(
    () => () => {
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
    },
    [],
  );

  const handleSessionError = useCallback(
    (err: unknown): boolean => {
      if (err instanceof SessionExpiredError) {
        expireSession();
        return true;
      }
      return false;
    },
    [expireSession],
  );

  const load = useCallback(
    async (mode: "initial" | "retry") => {
      if (!token) return;
      if (mode === "initial") setLoading(true);
      setError(null);
      try {
        const matrix = sanitizeInboxPermissions(await fetchPermissions(token));
        setSaved(matrix);
        setDraft(toDraft(matrix));
        setMatrix(matrix); // publica a fonte de verdade no menu/dashboard
        setLoaded(true);
      } catch (err) {
        if (handleSessionError(err)) return;
        setError(
          err instanceof ApiError ? err.message : "Não foi possível carregar as permissões.",
        );
      } finally {
        setLoading(false);
      }
    },
    [token, handleSessionError, setMatrix],
  );

  useEffect(() => {
    void load("initial");
  }, [load]);

  const toggle = useCallback((role: string, screen: string, on: boolean) => {
    if (isScreenLocked(role as Exclude<Role, "admin">, screen)) return;
    setDraft((prev) => {
      const next: Record<string, Set<string>> = {};
      for (const r of EDITABLE_ROLES) next[r] = new Set(prev[r] ?? []);
      if (on) next[role]?.add(screen);
      else next[role]?.delete(screen);
      return next;
    });
  }, []);

  const draftMatrix = useMemo(() => fromDraft(draft), [draft]);
  const dirty = useMemo(() => !sameMatrix(draftMatrix, saved), [draftMatrix, saved]);
  const changes = EDITABLE_ROLES.flatMap((role) => visibleScreens.flatMap((screen) => {
    if (isScreenLocked(role, screen)) return [];
    const before = saved[role]?.includes(screen) ?? false;
    const after = draft[role]?.has(screen) ?? false;
    return before === after ? [] : [`${ROLE_DEFS[role].label}: ${after ? "liberar" : "remover"} ${SCREEN_LABEL[screen] ?? screen}`];
  }));

  useEffect(() => {
    if (!dirty) return;
    const currentUrl = window.location.href;
    const currentIndex = getHashRouteHistoryIndex();
    let acceptedUrl: string | null = null;
    let restoring = false;
    let leaving = false;
    const onLeave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    const onRouteLeave = (event: Event): boolean => {
      if (leaving) return true;
      if (event.type === "logout") return (leaving = window.confirm(UNSAVED_QUESTION));
      const destination = window.location.href;
      if (restoring) {
        event.stopImmediatePropagation();
        if (destination === currentUrl && event.type === "hashchange") restoring = false;
        return false;
      }
      if (destination === currentUrl) return true;
      if (event.type === "hashchange" && destination === acceptedUrl) {
        acceptedUrl = null;
        return true;
      }
      if (window.confirm(UNSAVED_QUESTION)) {
        if (event.type === "popstate") acceptedUrl = destination;
        return true;
      }
      // O veto no assinante impede a publicação da rota durante a volta.
      // Restaurar o cursor mantém destinos/states de Back e Forward.
      event.stopImmediatePropagation();
      const destinationIndex = getHashRouteHistoryIndex();
      restoring = true;
      window.history.go(currentIndex - destinationIndex);
      return false;
    };
    const removeHashGuard = registerHashRouteGuard(onRouteLeave);
    window.addEventListener("beforeunload", onLeave);
    window.addEventListener("popstate", onRouteLeave, true);
    return () => {
      removeHashGuard();
      window.removeEventListener("beforeunload", onLeave);
      window.removeEventListener("popstate", onRouteLeave, true);
    };
  }, [dirty]);

  const save = useCallback(async () => {
    if (!token || !dirty || saving) return;
    setSaving(true);
    setError(null);
    try {
      const persistedRaw = await savePermissions(token, draftMatrix);
      const effective = sanitizeInboxPermissions(persistedRaw);
      const serverAdjusted = !sameSubmittedPermissions(persistedRaw, draftMatrix);
      setSaved(effective);
      setDraft(toDraft(effective));
      setMatrix(effective); // menu/dashboard refletem a matriz efetiva retornada pelo servidor
      flashToast(
        serverAdjusted
          ? {
              kind: "err",
              text: "Algumas concessões não são permitidas e foram ignoradas; o servidor ajustou a matriz para o estado efetivo.",
            }
          : { kind: "ok", text: "Permissões salvas — menu atualizado." },
      );
    } catch (err) {
      if (handleSessionError(err)) return;
      flashToast({
        kind: "err",
        text: err instanceof ApiError ? err.message : "Não foi possível salvar as permissões.",
      });
    } finally {
      setSaving(false);
    }
  }, [token, dirty, saving, draftMatrix, setMatrix, flashToast, handleSessionError]);

  const discard = useCallback(() => {
    setDraft(toDraft(saved));
  }, [saved]);

  const showSkeleton = loading && !loaded;

  return (
    <div className="screen admin-screen permissions-screen administration-ux" key="permissoes">
      <div className="screen-head">
        <div className="titles">
          <h2>Permissões por papel</h2>
          <p>Defina o que cada responsabilidade pode acessar no painel.</p>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={discard} disabled={!dirty || saving}>
            Descartar
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void save()}
            disabled={!dirty || saving}
            aria-busy={saving || undefined}
          >
            {saving ? "Salvando…" : "Salvar permissões"}
          </button>
        </div>
      </div>

      {error ? (
        <div className="error-banner" role="alert">
          <Icon name="alert" />
          <span>{error}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void load("retry")}
            disabled={loading}
          >
            Tentar novamente
          </button>
        </div>
      ) : null}

      <div className="card card-pad">
        <p className="perm-cap">
          Marque as telas liberadas para cada papel. As mudanças valem no menu
          assim que você salvar. <strong>Administrador</strong> tem acesso total
          e não é editável. <strong>Conversas</strong> só pode ser liberada aos
          papéis de atendimento (Pastor, Líder G12, Líder de Consolidação, Líder
          de Célula e Operador). Papéis acumulados somam os acessos; as ações
          continuam sujeitas à autorização do servidor.
        </p>

        {showSkeleton ? (
          <div className="queue">
            {Array.from({ length: 6 }).map((_, i) => (
              <div className="qitem skeleton" key={i}>
                <div className="qbody">
                  <div className="sk-line sk-md" />
                  <div className="sk-line sk-sm" />
                </div>
              </div>
            ))}
          </div>
        ) : loaded ? (
          <>
          <div className="perm-mobile">
            <div className="field">
              <label htmlFor="permission-role">Responsabilidade</label>
              <select id="permission-role" value={selectedRole} disabled={saving}
                onChange={(event) => setSelectedRole(event.target.value as Exclude<Role, "admin">)}>
                {EDITABLE_ROLES.map((role) => <option key={role} value={role}>{ROLE_DEFS[role].label}</option>)}
              </select>
            </div>
            <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
              <legend className="panel-title">Acessos desta responsabilidade</legend>
              {visibleScreens.map((screen) => {
                const label = SCREEN_LABEL[screen] ?? screen;
                const centralLocked = selectedRole !== CENTRAL_ROLE && isCentralOnlyScreen(screen);
                const inboxLocked = screen === INBOX_SCREEN && !isInboxEligibleRole(selectedRole);
                if (screen === "dashboard" || centralLocked) {
                  return (
                    <label className="perm-access-row" key={screen}>
                      <span>{label}</span>
                      <span className="sub">
                        {screen === "dashboard" ? "Garantido" : "Restrito a pastor/admin"}
                      </span>
                    </label>
                  );
                }
                if (inboxLocked) {
                  return (
                    <div className="perm-access-row" key={screen} title={INBOX_LOCK_TEXT}>
                      <span>{label}</span>
                      <span className="sub">{INBOX_LOCK_TEXT}</span>
                    </div>
                  );
                }
                return (
                  <label className="perm-access-row" key={screen}>
                    <span>{label}</span>
                    <input
                      type="checkbox"
                      checked={draft[selectedRole]?.has(screen) ?? false}
                      disabled={saving}
                      aria-label={`${ROLE_DEFS[selectedRole].label} vê ${label}`}
                      onChange={(event) => toggle(selectedRole, screen, event.target.checked)}
                    />
                  </label>
                );
              })}
            </fieldset>
          </div>
          <div className="perm-desktop">
          <div className="perm-wrap" tabIndex={0} role="region" aria-label="Matriz de acessos por papel">
            <table className="perm-table">
              <caption className="sr-only">Telas liberadas por papel. Hoje é garantido; áreas centrais continuam restritas e Conversas é restrita aos papéis de atendimento (Pastor, Líder G12, Líder de Consolidação, Líder de Célula e Operador).</caption>
              <thead>
                <tr>
                  <th scope="col">Papel</th>
                  {visibleScreens.map((screen) => (
                    <th scope="col" key={screen}>{SCREEN_LABEL[screen] ?? screen}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {EDITABLE_ROLES.map((role) => (
                  <tr key={role}>
                    <th scope="row">{ROLE_DEFS[role].label}</th>
                    {visibleScreens.map((screen) => {
                      if (screen === "dashboard") {
                        return (
                          <td
                            key={screen}
                            className="locked"
                            title="Hoje é garantido a todos"
                          >
                            <span aria-label="Acesso garantido">Sim</span>
                          </td>
                        );
                      }
                      if (role !== CENTRAL_ROLE && isCentralOnlyScreen(screen)) {
                        return (
                          <td
                            key={screen}
                            className="locked"
                            title="Tela exclusiva de pastor e administrador"
                          >
                            <span aria-label="Acesso restrito a pastor e administrador">Restrito</span>
                          </td>
                        );
                      }
                      const label = SCREEN_LABEL[screen] ?? screen;
                      if (screen === INBOX_SCREEN && !isInboxEligibleRole(role)) {
                        return (
                          <td
                            key={screen}
                            className="locked"
                            title={INBOX_LOCK_TEXT}
                          >
                            <span>
                              Indisponível
                              <span className="sr-only"> — {INBOX_LOCK_TEXT}</span>
                            </span>
                          </td>
                        );
                      }
                      const on = draft[role]?.has(screen) ?? false;
                      return (
                        <td key={screen}>
                          <input
                            type="checkbox"
                            checked={on}
                            disabled={saving}
                            aria-label={`${ROLE_DEFS[role].label} vê ${label}`}
                            onChange={(e) => toggle(role, screen, e.target.checked)}
                          />
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p id={desktopInboxHintId} className="perm-cap perm-lock-legend">
            Conversas: <strong>{INBOX_LOCK_TEXT}</strong> (Pastor, Líder G12, Líder de Consolidação, Líder de Célula e Operador).
          </p>
          </div>
          </>
        ) : null}
        {dirty ? (
          <div className="admin-context perm-review" role="status">
            <strong>{changes.length} {changes.length === 1 ? "alteração não salva" : "alterações não salvas"}</strong>
            <details className="admin-disclosure">
              <summary>Revisar alterações de acesso</summary>
              <ul>{changes.map((change) => <li key={change}>{change}</li>)}</ul>
            </details>
            <p>Salvar atualiza o menu. Descartar recupera a matriz salva.</p>
          </div>
        ) : null}
      </div>

      {toast ? (
        <div
          className={`toast ${toast.kind}`}
          role={toast.kind === "err" ? "alert" : "status"}
        >
          <Icon name={toast.kind === "ok" ? "check" : "alert"} />
          <span>{toast.text}</span>
        </div>
      ) : null}
    </div>
  );
}
