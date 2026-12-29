// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PendingReportsList } from "@/components/central-celula/PendingReportsList";
import { ApiError } from "@/lib/dashboard-api";
import { MinhaCelulaLider } from "./MinhaCelulaLider";

const fixture = vi.hoisted(() => ({
  user: { appUserId: "conta-a", churchId: "igreja-a", roles: ["pastor", "lider_celula"] },
  token: "sessao-ficticia-a",
  expireSession: () => {},
  cell: "celula-a",
  meetings: vi.fn(),
  reports: vi.fn(),
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => fixture }));
vi.mock("@/lib/cell-central-api", () => ({ getPendingReports: fixture.reports }));
vi.mock("@/lib/cells-api", () => ({
  getMyLedCells: async () => [{ id: fixture.cell, nome: fixture.cell }],
  getCellMembers: async () => ({ members: [] }),
  listReunioes: fixture.meetings,
  fetchCellDetail: async () => ({ nome: fixture.cell }),
}));
vi.mock("@/lib/today-reports-api", () => ({ fetchPendingReportMeetingIds: async () => new Set(["prioridade"]) }));
vi.mock("./MeetingReportForm", () => ({ MeetingReportForm: ({ reuniaoId }: { reuniaoId: string }) => <p>Relatório {reuniaoId}</p> }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fixture.user = { appUserId: "conta-a", churchId: "igreja-a", roles: ["pastor", "lider_celula"] };
  fixture.token = "sessao-ficticia-a";
  fixture.cell = "celula-a";
  fixture.reports.mockReset();
  fixture.meetings.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const renderPending = () => act(async () => root.render(<PendingReportsList token={fixture.token} />));
const renderLeader = () => act(async () => root.render(<MinhaCelulaLider />));
const picker = () => host.querySelector<HTMLSelectElement>("#reuniao-picker");
const labels = () => [...(picker()?.options ?? [])].map((option) => option.textContent);
const pending = (celula_nome: string, hora = "00:00") => ({
  items: [{ reuniao_id: celula_nome, celula_id: "celula-a", celula_nome, lider_nome: "Liderança fictícia", data: "2026-12-23", hora }],
});
const meetings = (tema: string, hour = "19:30") => [
  { id: "primeira", data: "2026-12-23", hora: hour, tema, status: "planejada" },
  { id: "segunda", data: "2026-12-23", hora: "20:30", tema, status: "planejada" },
];

function defer(api: ReturnType<typeof vi.fn>) {
  let resolve!: (value: unknown) => void;
  let reject!: (err: Error) => void;
  api.mockReturnValueOnce(new Promise((win, lose) => { resolve = win; reject = lose; }));
  return {
    resolve: (value: unknown) => act(async () => resolve(value)),
    reject: (err: Error) => act(async () => reject(err)),
  };
}

describe("Ver relatórios", () => {
  it.each(["appUserId", "churchId"] as const)("retorno após troca de %s não reapresenta a consulta velha", async (dimension) => {
    const first = defer(fixture.reports);
    await renderPending();
    const other = defer(fixture.reports);
    const original = fixture.user;
    fixture.user = { ...original, [dimension]: "outro-contexto" };
    await renderPending();
    const last = defer(fixture.reports);
    fixture.user = original;
    await renderPending();
    expect(fixture.reports).toHaveBeenCalledTimes(3);
    await last.resolve(pending("Célula atual"));
    await other.reject(new ApiError(500, "Erro da outra identidade"));
    await first.resolve(pending("Célula da primeira consulta"));
    expect(host.textContent).toContain("Célula atual");
    expect(host.textContent).toContain("às 00:00");
    expect(host.textContent).not.toContain("Célula da primeira consulta");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("renovação da mesma conta mantém as linhas até a projeção mais recente", async () => {
    fixture.reports.mockResolvedValueOnce(pending("Primeira leitura"));
    await renderPending();
    const prior = defer(fixture.reports);
    fixture.token = "renovado";
    await renderPending();
    const last = defer(fixture.reports);
    fixture.token = "renovado-novamente";
    await renderPending();
    expect(host.textContent).toContain("Primeira leitura");
    await last.resolve(pending("Projeção atual", "20:30"));
    await prior.resolve(pending("Projeção atrasada", "19:30"));
    expect(host.textContent).toContain("Projeção atual");
    expect(host.textContent).toContain("às 20:30");
    expect(host.textContent).not.toContain("Projeção atrasada");
  });

  it("um sucesso antigo não termina o carregamento da primeira consulta vigente", async () => {
    const old = defer(fixture.reports);
    await renderPending();
    const current = defer(fixture.reports);
    fixture.token = "renovado";
    await renderPending();
    await old.resolve(pending("Projeção atrasada"));
    expect(host.querySelector(".sk-line")).not.toBeNull();
    expect(host.textContent).not.toContain("Projeção atrasada");
    await current.reject(new ApiError(500, "Falha atual"));
    expect(host.querySelector(".sk-line")).toBeNull();
    expect(host.textContent).toContain("Falha atual");
  });
});

describe("Minha Célula", () => {
  it.each(["conta", "célula"] as const)("descarta opções ao trocar e voltar à %s e ignora os retornos antigos", async (dimension) => {
    fixture.meetings.mockResolvedValueOnce(meetings("Agenda original"));
    await renderLeader();
    expect(labels().join()).toContain("Agenda original");

    const old = defer(fixture.meetings);
    fixture.token = "renovado";
    await renderLeader();
    const next = defer(fixture.meetings);
    const initial = fixture.user;
    if (dimension === "conta") fixture.user = { ...initial, appUserId: "conta-b" };
    else {
      fixture.cell = "celula-b";
      fixture.expireSession = () => {};
    }
    await renderLeader();
    expect(labels()).toEqual([]);

    const last = defer(fixture.meetings);
    if (dimension === "conta") fixture.user = initial;
    else {
      fixture.cell = "celula-a";
      fixture.expireSession = () => {};
    }
    await renderLeader();
    expect(labels()).toEqual([]);
    await last.resolve(meetings("Agenda mais recente"));
    await old.resolve(meetings("Agenda anterior"));
    await next.reject(new ApiError(500, "Erro das opções antigas"));
    expect(labels().join()).toContain("Agenda mais recente");
    expect(labels().join()).not.toContain("Agenda anterior");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("renovação conserva seleção elegível e mostra os horários novos na ordem recebida", async () => {
    fixture.meetings.mockResolvedValueOnce(meetings("Agenda inicial"));
    await renderLeader();
    await act(async () => {
      picker()!.value = "segunda";
      picker()!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const old = defer(fixture.meetings);
    fixture.token = "renovado";
    await renderLeader();
    const current = defer(fixture.meetings);
    fixture.token = "renovado-novamente";
    await renderLeader();

    expect(picker()!.value).toBe("segunda");
    await current.resolve(meetings("Agenda renovada", "00:00").reverse());
    await old.resolve(meetings("Agenda atrasada"));
    expect(picker()!.value).toBe("segunda");
    expect(labels()[0]).toContain("20:30");
    expect(labels()[1]).toContain("00:00");
    expect(labels().join()).toContain("Agenda renovada");
    expect(host.textContent).toContain("Relatório segunda");
  });

  it("escolhe a reunião pendente se o ID anterior não está na lista vigente", async () => {
    fixture.meetings.mockResolvedValueOnce(meetings("Agenda inicial"));
    await renderLeader();
    expect(picker()!.value).toBe("primeira");

    fixture.meetings.mockResolvedValueOnce([{ ...meetings("Agenda nova")[0], id: "prioridade" }]);
    fixture.token = "renovado";
    await renderLeader();
    expect(picker()!.value).toBe("prioridade");
    expect(host.textContent).toContain("Relatório prioridade");
    expect(host.textContent).not.toContain("Relatório primeira");
  });

  it("uma falha antiga não substitui o carregamento e a falha do GET atual", async () => {
    const old = defer(fixture.meetings);
    await renderLeader();
    const current = defer(fixture.meetings);
    fixture.token = "renovado";
    await renderLeader();
    await old.reject(new ApiError(500, "Falha antiga"));
    expect(host.querySelector('[aria-label="Carregando sua célula"]')).not.toBeNull();
    expect(host.textContent).not.toContain("Falha antiga");
    await current.reject(new ApiError(500, "Falha atual"));
    expect(host.querySelector('[aria-label="Carregando sua célula"]')).toBeNull();
    expect(host.textContent).toContain("Falha atual");
    expect(picker()).toBeNull();
  });
});
