// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { PendingReportsList } from "./PendingReportsList";

const { getPendingReports } = vi.hoisted(() => ({ getPendingReports: vi.fn() }));
vi.mock("@/lib/cell-central-api", () => ({ getPendingReports }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { appUserId: "conta-exemplo", churchId: "igreja-exemplo" } }) }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

it("exibe a hora de cada reunião junto à data e aceita a resposta antiga", async () => {
  const sameDay = { celula_id: "c1", celula_nome: "Célula Fictícia", lider_nome: "Líder Fictício", data: "2026-12-23" };
  const items = [
    { ...sameDay, reuniao_id: "primeira", hora: "19:30" },
    { ...sameDay, reuniao_id: "segunda", hora: "20:30" },
    { ...sameDay, reuniao_id: "meia-noite", hora: "00:00" },
    { ...sameDay, reuniao_id: "sem-hora" },
    { ...sameDay, reuniao_id: "hora-nula", hora: null },
    { ...sameDay, reuniao_id: "hora-invalida", hora: "19:30:00" },
  ];
  getPendingReports.mockResolvedValue({ items });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<PendingReportsList token="ficticio" />));
    const dates = [...container.querySelectorAll("tbody tr td:last-child")].map((cell) => cell.textContent);
    const date = "23 de dezembro de 2026";
    expect(dates).toEqual([`${date} às 19:30`, `${date} às 20:30`, `${date} às 00:00`, date, date, date]);
    expect(getPendingReports).toHaveBeenCalledExactlyOnceWith("ficticio");
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
