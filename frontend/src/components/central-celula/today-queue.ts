import { formatMeetingReportDate } from "@/components/minha-celula/format";
import type {
  CellHealth,
  CentralDashboard,
  PendingReportItem,
} from "@/lib/cell-central-api";
import { requestTypeLabel } from "@/lib/cell-request-view";
import type { CellRequest } from "@/lib/cell-requests-api";
import type { MultiplicacaoPendente } from "@/lib/multiplicacoes-api";

import type { CentralTab } from "./types";

export type TodayKind = "report" | "request" | "multiplication" | "health";

export interface TodayItem {
  id: string;
  kind: TodayKind;
  title: string;
  meta: string;
  action: string;
  goTo: CentralTab;
  requestId?: string;
  sortAt: number;
}

const KIND_WEIGHT: Record<TodayKind, number> = {
  report: 0,
  request: 1,
  multiplication: 2,
  health: 3,
};

export function countActionableItems(dashboard: CentralDashboard | null): number {
  if (!dashboard) return 0;
  return (
    dashboard.relatorios_pendentes +
    dashboard.solicitacoes_aguardando +
    dashboard.celulas_com_alerta
  );
}

export function healthNeedsAttention(cell: CellHealth): boolean {
  return cell.status === "critico" || cell.status === "atencao" || cell.vermelhos > 0 || cell.alertas > 0;
}

export function healthStatusLabel(cell: CellHealth): string {
  if (cell.status === "critico" || cell.vermelhos > 1) return "Crítica";
  if (cell.status === "atencao" || cell.alertas > 0 || cell.vermelhos > 0) return "Atenção";
  return "Saudável";
}

function stamp(value: string | null | undefined): number {
  if (!value) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(value.length === 10 ? `${value}T12:00:00` : value);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

export function buildTodayQueue(input: {
  reports: readonly PendingReportItem[];
  requests: readonly CellRequest[];
  multiplications: readonly MultiplicacaoPendente[];
  health: readonly CellHealth[];
}): TodayItem[] {
  const items: TodayItem[] = input.reports.map((report) => ({
    id: `report:${report.reuniao_id}`,
    kind: "report",
    title: `Relatório pendente · ${report.celula_nome}`,
    meta: `${report.lider_nome} · reunião em ${formatMeetingReportDate(report.data, report.hora)}`,
    action: "Ver relatórios",
    goTo: "cells",
    sortAt: stamp(report.data),
  }));

  // A lista de multiplicações não traz o nome da célula; a de solicitações traz.
  const cellNames = new Map(input.requests.map((request) => [request.id, request.celula_nome]));
  const withCell = (title: string, requestId: string) =>
    [title, cellNames.get(requestId)].filter(Boolean).join(" · ");

  for (const request of input.requests) {
    if (request.tipo === "multiplicacao") continue;
    items.push({
      id: `request:${request.id}`,
      kind: "request",
      title: withCell(requestTypeLabel(request.tipo), request.id),
      meta: request.created_at ?? "Aguardando decisão",
      action: "Decidir",
      goTo: "requests",
      requestId: request.id,
      sortAt: stamp(request.created_at),
    });
  }

  for (const multiplication of input.multiplications) {
    items.push({
      id: `mult:${multiplication.id}`,
      kind: "multiplication",
      title: withCell("Multiplicação aguardando", multiplication.id),
      meta: multiplication.created_at ?? "Aguardando decisão",
      action: "Decidir",
      goTo: "requests",
      requestId: multiplication.id,
      sortAt: stamp(multiplication.created_at),
    });
  }

  for (const cell of input.health) {
    if (!healthNeedsAttention(cell)) continue;
    items.push({
      id: `health:${cell.celula_id}`,
      kind: "health",
      title: `${cell.celula_nome} precisa de cuidado`,
      meta: `${healthStatusLabel(cell)} · ${cell.vermelhos} vermelho(s), ${cell.alertas} alerta(s)`,
      action: "Ver saúde",
      goTo: "cells",
      sortAt: stamp(null),
    });
  }

  return items.sort((a, b) => {
    const byKind = KIND_WEIGHT[a.kind] - KIND_WEIGHT[b.kind];
    if (byKind !== 0) return byKind;
    return a.sortAt - b.sortAt;
  });
}
