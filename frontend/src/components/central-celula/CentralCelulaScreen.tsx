"use client";

import "../cells/operations-ux-v2.css";

/**
 * Central de Célula (Jornada G12 > Discipular > Central de Célula).
 *
 * Superfície da Central — SÓ para pastor/admin (guarda no cliente; a aba já é
 * derivada por permissão), NUNCA dentro de Minha Célula. Casca com 5 abas
 * roláveis (CentralTabs): Dashboard, Gerenciar células, Solicitações, Avisos e
 * Materiais. Cada aba é um painel próprio que consome os endpoints da Central
 * (cell-central-api, cell-requests-api, cell-notices-api, cell-materials-api,
 * multiplicacoes-api). O dashboard é buscado aqui (fonte única dos badges) e
 * recarregado quando uma aba altera o estado (onChanged). Master-detail no
 * desktop e empilhado no mobile, no mesmo código-base.
 */
import { useCallback, useEffect, useState } from "react";

import { DsEmptyState } from "@/components/ds/EmptyState";
import { DsToast, DsToastRegion } from "@/components/ds/Toast";
import { Icon } from "@/lib/icons";
import { SessionExpiredError } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { PedidosLideranca } from "../enviar/PedidosLideranca";
import { ApiError } from "@/lib/dashboard-api";
import { getDashboard, type CentralDashboard } from "@/lib/cell-central-api";
import { isHidden } from "@/lib/hidden-features";

import { VisitCellSuggestions } from "../contacts/VisitCellSuggestions";
import { CentralTabs } from "./CentralTabs";
import { DashboardPanel } from "./DashboardPanel";
import { ManageCellsPanel } from "./ManageCellsPanel";
import { RequestsPanel } from "./RequestsPanel";
import { NoticesPanel } from "./NoticesPanel";
import { MaterialsPanel } from "./MaterialsPanel";
import type { CentralTab, CentralToast } from "./types";

export function CentralCelulaScreen() {
  const { token, user, expireSession } = useAuth();
  const isCentral = user?.roles.includes("pastor") || user?.roles.includes("admin") || false;

  const [tab, setTab] = useState<CentralTab>("dashboard");
  const [requestToOpen, setRequestToOpen] = useState<string | null>(null);
  const [revealHealth, setRevealHealth] = useState(false);
  const openTab = useCallback((nextTab: CentralTab, showHealth = false) => {
    setRequestToOpen(null);
    setRevealHealth(nextTab === "cells" && showHealth);
    setTab(nextTab);
  }, []);
  const [dashboard, setDashboard] = useState<CentralDashboard | null>(null);
  const [loadingDash, setLoadingDash] = useState(true);
  const [dashError, setDashError] = useState<string | null>(null);

  // Gate 10: sem timer manual — o DsToast é o dono do ciclo de vida (ok
  // auto-dismiss 3600ms; err persistente até fechar), igual ao contrato do
  // Gate 9.1 em Minha Célula.
  const [toast, setToast] = useState<CentralToast | null>(null);
  const flashToast = useCallback((t: CentralToast) => setToast(t), []);

  const loadDashboard = useCallback(
    async (mode: "initial" | "reload") => {
      if (!token || !isCentral) return;
      if (mode === "initial") setLoadingDash(true);
      setDashError(null);
      try {
        const data = await getDashboard(token);
        setDashboard(data);
      } catch (err) {
        if (err instanceof SessionExpiredError) {
          expireSession();
          return;
        }
        setDashError(err instanceof ApiError ? err.message : "Não foi possível carregar o painel da central.");
      } finally {
        setLoadingDash(false);
      }
    },
    [token, isCentral, expireSession],
  );

  useEffect(() => {
    void loadDashboard("initial");
  }, [loadDashboard]);

  const refreshDashboard = useCallback(() => {
    void loadDashboard("reload");
  }, [loadDashboard]);

  // Guarda de papel: a Central é exclusiva de pastor/admin.
  if (!isCentral) {
    return (
      <div className="screen cc access-screen" key="central-celula">
        <div className="card">
          <DsEmptyState
            illustration={<Icon name="lock" />}
            title="Acesso restrito"
            hint="A Central de Célula é exclusiva de pastores e administradores."
          />
        </div>
      </div>
    );
  }

  const badges: Partial<Record<CentralTab, number>> = {
    requests: dashboard?.solicitacoes_aguardando ?? 0,
  };

  return (
    <div className="screen cc ops-v2" key="central-celula">
      <div className="screen-head">
        <div className="titles">
          <h2>Central de Célula</h2>
          <p>Veja quem precisa de atenção hoje e decida o próximo passo de cada célula.</p>
        </div>
      </div>

      <section className="cc-workspace" aria-label="Gestão central das células">
        {tab === "dashboard" && !isHidden("sugestoesPorVisita") ? <VisitCellSuggestions onConfirmed={refreshDashboard} /> : null}
        <CentralTabs active={tab} onChange={openTab} badges={badges}>
          {tab === "dashboard" && token ? (
            <DashboardPanel
              token={token}
              dashboard={dashboard}
              loading={loadingDash}
              error={dashError}
              onRetry={() => void loadDashboard("initial")}
              onGoTo={openTab}
              onDecideRequest={(requestId) => {
                openTab("requests");
                setRequestToOpen(requestId);
              }}
            />
          ) : null}

          {tab === "cells" && token ? (
            <ManageCellsPanel token={token} onToast={flashToast} onChanged={refreshDashboard} revealHealth={revealHealth} />
          ) : null}

          {tab === "requests" && token ? (
            <>
              {!isHidden("pedidoAbrirCelula") || !isHidden("pedidoNomearLider") ? (
                <PedidosLideranca token={token} onExpired={expireSession} central
                  abertura={!isHidden("pedidoAbrirCelula")} nomeacao={!isHidden("pedidoNomearLider")} />
              ) : null}
              <RequestsPanel initialRequestId={requestToOpen} token={token} onToast={flashToast} onChanged={refreshDashboard} />
            </>
          ) : null}

          {tab === "notices" && token ? (
            <NoticesPanel token={token} onToast={flashToast} onChanged={refreshDashboard} />
          ) : null}

          {tab === "materials" && token ? (
            <MaterialsPanel token={token} onToast={flashToast} onChanged={refreshDashboard} />
          ) : null}
        </CentralTabs>
      </section>

      <DsToastRegion>
        {toast ? (
          toast.kind === "ok" ? (
            <DsToast kind="ok" text={toast.text} duration={3600} onDismiss={() => setToast(null)} />
          ) : (
            <DsToast kind="err" text={toast.text} onDismiss={() => setToast(null)} />
          )
        ) : null}
      </DsToastRegion>
    </div>
  );
}
