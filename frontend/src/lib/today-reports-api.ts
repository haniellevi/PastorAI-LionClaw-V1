import { authedFetch } from "./dashboard-api";

export interface TodayReports {
  pendentes: number;
  atrasados: number;
  sem_horario: number;
}

export async function fetchTodayReports(token: string, signal: AbortSignal): Promise<TodayReports | "legacy" | null> {
  const response = await authedFetch(token, "/dashboard/today-reports?page_size=1", {
    signal,
    cache: "no-store",
  });
  if (response.status === 404 || response.status === 405) return "legacy";
  if (!response.ok) return null;
  const data = await response.json() as Partial<TodayReports>;
  const { pendentes, atrasados, sem_horario } = data;
  if (typeof pendentes !== "number" || typeof atrasados !== "number" || typeof sem_horario !== "number") {
    return null;
  }
  return { pendentes, atrasados, sem_horario };
}

/** Reuniões do líder que ainda devem relatório: as mesmas que o botão de Hoje conta. */
export async function fetchPendingReportMeetingIds(token: string): Promise<ReadonlySet<string>> {
  const response = await authedFetch(token, "/dashboard/today-reports?page_size=100", { cache: "no-store" });
  if (!response.ok) return new Set();
  const { items } = await response.json() as { items?: Array<{ reuniao_id: string }> };
  return new Set(items?.map((item) => item.reuniao_id));
}
