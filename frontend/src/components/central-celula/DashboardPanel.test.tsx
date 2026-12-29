// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionExpiredError } from "@/lib/api";
import { ApiError } from "@/lib/dashboard-api";
import type { CentralDashboard } from "@/lib/cell-central-api";

import { DashboardPanel } from "./DashboardPanel";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  expireSession: vi.fn(),
  getHealth: vi.fn(),
  getPendingReports: vi.fn(),
  getMultiplicacoesList: vi.fn(),
  listRequests: vi.fn(),
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ expireSession: mocks.expireSession }),
}));

vi.mock("@/lib/cell-central-api", () => ({
  getHealth: mocks.getHealth,
  getPendingReports: mocks.getPendingReports,
}));

vi.mock("@/lib/cell-requests-api", () => ({
  listRequests: mocks.listRequests,
}));

vi.mock("@/lib/multiplicacoes-api", () => ({
  getMultiplicacoesList: mocks.getMultiplicacoesList,
}));

const dashboard: CentralDashboard = {
  relatorios_pendentes: 2,
  solicitacoes_aguardando: 3,
  celulas_com_alerta: 1,
  multiplicacoes_pendentes: 2,
  avisos_recentes: 0,
  materiais_recentes: 0,
};

let container: HTMLDivElement;
let root: Root;

function props(token: string) {
  return {
    token,
    dashboard,
    loading: false,
    error: null,
    onRetry: vi.fn(),
    onGoTo: vi.fn(),
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getPendingReports.mockResolvedValue({ items: [], page: 1, page_size: 8 });
  mocks.listRequests.mockResolvedValue({ items: [], page: 1, pageSize: 8, total: 0 });
  mocks.getMultiplicacoesList.mockResolvedValue({ pendentes: [] });
  mocks.getHealth.mockResolvedValue({ cells: [] });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("DashboardPanel", () => {
  it("não anuncia ausência sem dashboard confirmado, mesmo com a página de fila vazia", async () => {
    await act(async () => root.render(<DashboardPanel {...props("token-a")} dashboard={null} error="Resumo indisponível." />));
    await flush();
    expect(container.textContent).toContain("Resumo indisponível.");
    expect(container.textContent).not.toContain("Nenhuma exceção aberta");
    expect(container.textContent).not.toContain("Fila da Central zerada");
    expect(container.querySelector(".central-cards")).toBeNull();
  });

  it("não converte falha da fila em vazio e confirma ausência após retry", async () => {
    const emptyDashboard = { ...dashboard, relatorios_pendentes: 0, solicitacoes_aguardando: 0, celulas_com_alerta: 0, multiplicacoes_pendentes: 0 };
    mocks.getPendingReports.mockRejectedValueOnce(new ApiError(500, "Fila indisponível."));
    await act(async () => root.render(<DashboardPanel {...props("token-a")} dashboard={emptyDashboard} />));
    await flush();
    expect(container.textContent).toContain("Fila indisponível.");
    expect(container.textContent).not.toContain("Nenhuma exceção aberta");
    expect(container.textContent).not.toContain("Fila da Central zerada");
    const retry = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("Tentar novamente"))!;
    await act(async () => retry.click());
    await flush();
    expect(container.textContent).toContain("Nenhuma pendência na lista carregada.");
  });

  it("não duplica multiplicações no resumo de pendências", async () => {
    await act(async () => root.render(<DashboardPanel {...props("token-a")} />));
    await flush();

    expect(container.textContent).toContain("6 no total da igreja.");
  });

  it("expira a sessão quando uma leitura da fila rejeita o token", async () => {
    mocks.getPendingReports.mockRejectedValue(new SessionExpiredError());

    await act(async () => root.render(<DashboardPanel {...props("token-a")} />));
    await flush();

    expect(mocks.expireSession).toHaveBeenCalledTimes(1);
  });

  it("limpa dados anteriores enquanto carrega uma nova sessão", async () => {
    mocks.getPendingReports.mockResolvedValueOnce({
      items: [
        {
          reuniao_id: "r1",
          celula_id: "c1",
          celula_nome: "Célula da sessão A",
          lider_nome: "Líder A",
          data: "2026-08-10",
        },
      ],
      page: 1,
      page_size: 8,
    });

    await act(async () => root.render(<DashboardPanel {...props("token-a")} />));
    await flush();
    expect(container.textContent).toContain("Célula da sessão A");

    mocks.getPendingReports.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => root.render(<DashboardPanel {...props("token-b")} />));

    expect(container.textContent).not.toContain("Célula da sessão A");
  });

  it("lista todas as pendências além de 8 para o número e a lista dizerem a mesma coisa", async () => {
    const reports = Array.from({ length: 6 }, (_, i) => ({
      reuniao_id: `r${i + 1}`,
      celula_id: `c${i + 1}`,
      celula_nome: `Célula ${i + 1}`,
      lider_nome: `Líder ${i + 1}`,
      data: `2026-08-0${i + 1}`,
    }));
    const requests = [
      {
        id: "q1",
        celula_id: "c1",
        celula_nome: "Célula 1",
        solicitante_id: null,
        pessoa_id: null,
        tipo: "alterar_horario",
        status: "aguardando",
        payload_proposto: {},
        payload_atual: null,
        motivo: null,
        observacao_central: null,
        decidido_por: null,
        decidido_em: null,
        created_at: "2026-08-10T10:00:00Z",
        updated_at: null,
      },
      {
        id: "q2",
        celula_id: "c2",
        celula_nome: "Célula 2",
        solicitante_id: null,
        pessoa_id: null,
        tipo: "alterar_dia",
        status: "aguardando",
        payload_proposto: {},
        payload_atual: null,
        motivo: null,
        observacao_central: null,
        decidido_por: null,
        decidido_em: null,
        created_at: "2026-08-11T10:00:00Z",
        updated_at: null,
      },
      {
        id: "m1",
        celula_id: "c3",
        celula_nome: "Célula 3",
        solicitante_id: null,
        pessoa_id: null,
        tipo: "multiplicacao",
        status: "aguardando",
        payload_proposto: {},
        payload_atual: null,
        motivo: null,
        observacao_central: null,
        decidido_por: null,
        decidido_em: null,
        created_at: "2026-08-12T10:00:00Z",
        updated_at: null,
      },
    ];
    const multiplications = [
      {
        id: "m1",
        celula_id: "c3",
        solicitante_id: null,
        tipo: "multiplicacao",
        status: "aguardando",
        payload_proposto: {},
        created_at: "2026-08-12T10:00:00Z",
      },
    ];
    const health = [
      {
        celula_id: "c4",
        celula_nome: "Célula 4",
        status: "ok",
        sinais: [],
        vermelhos: 1,
        alertas: 0,
      },
    ];
    mocks.getPendingReports.mockResolvedValueOnce({ items: reports, page: 1, page_size: 100 });
    mocks.listRequests.mockResolvedValueOnce({ items: requests, page: 1, pageSize: 200, total: 3 });
    mocks.getMultiplicacoesList.mockResolvedValueOnce({ pendentes: multiplications });
    mocks.getHealth.mockResolvedValueOnce({ cells: health });

    const tenDashboard: CentralDashboard = {
      relatorios_pendentes: 6,
      solicitacoes_aguardando: 3,
      celulas_com_alerta: 1,
      multiplicacoes_pendentes: 1,
      avisos_recentes: 0,
      materiais_recentes: 0,
    };
    await act(async () => root.render(<DashboardPanel {...props("token-a")} dashboard={tenDashboard} />));
    await flush();

    expect(mocks.getPendingReports).toHaveBeenCalledWith("token-a", 1, 100);
    expect(mocks.listRequests).toHaveBeenCalledWith("token-a", "aguardando", 1, 200);
    expect(mocks.getHealth).toHaveBeenCalledWith("token-a", 1, 100);
    expect(container.textContent).toContain("10 pendências pedem atenção.");
    expect(container.querySelectorAll(".cc-today-queue li")).toHaveLength(10);
    expect(container.textContent).toContain("Célula 4 precisa de cuidado");
  });

  it("avisa quantas aparecem na lista quando o total do servidor excede a página carregada", async () => {
    mocks.getPendingReports.mockResolvedValueOnce({
      items: [
        {
          reuniao_id: "r1",
          celula_id: "c1",
          celula_nome: "Célula 1",
          lider_nome: "Líder 1",
          data: "2026-08-10",
        },
      ],
      page: 1,
      page_size: 100,
    });

    await act(async () => root.render(<DashboardPanel {...props("token-a")} />));
    await flush();

    expect(container.textContent).toContain("1 pendência na lista. 6 no total da igreja.");
  });

  it("não diz que não há exceções quando a lista carregada tem pendências", async () => {
    mocks.getPendingReports.mockResolvedValueOnce({
      items: [
        {
          reuniao_id: "r1",
          celula_id: "c1",
          celula_nome: "Célula 1",
          lider_nome: "Líder 1",
          data: "2026-08-10",
        },
      ],
      page: 1,
      page_size: 100,
    });
    const zeroDashboard: CentralDashboard = {
      relatorios_pendentes: 0,
      solicitacoes_aguardando: 0,
      celulas_com_alerta: 0,
      multiplicacoes_pendentes: 0,
      avisos_recentes: 0,
      materiais_recentes: 0,
    };

    await act(async () => root.render(<DashboardPanel {...props("token-a")} dashboard={zeroDashboard} />));
    await flush();

    expect(container.textContent).not.toContain("Nenhuma exceção aberta");
    expect(container.textContent).toContain("1 pendência pede atenção.");
    expect(container.querySelectorAll(".cc-today-queue li")).toHaveLength(1);
  });

  it("abrir o card de células com alerta revela o painel de saúde na aba de células", async () => {
    const onGoTo = vi.fn();
    await act(async () => root.render(<DashboardPanel {...props("token-a")} onGoTo={onGoTo} />));
    await flush();

    const alertCard = Array.from(container.querySelectorAll(".central-card")).find((button) =>
      button.textContent?.includes("Células com alerta"),
    ) as HTMLButtonElement;
    await act(async () => alertCard.click());

    expect(onGoTo).toHaveBeenCalledWith("cells", true);
  });
});

it("distingue relatórios da mesma célula e data pela hora da reunião no texto do botão", async () => {
  const sameDay = { celula_id: "c1", celula_nome: "Célula Fictícia", lider_nome: "Líder Fictício", data: "2026-12-23" };
  const items = [
    { ...sameDay, reuniao_id: "primeira", hora: "19:30" },
    { ...sameDay, reuniao_id: "segunda", hora: "20:30" },
    { ...sameDay, reuniao_id: "meia-noite", hora: "00:00" },
    { ...sameDay, reuniao_id: "api-antiga" },
    { ...sameDay, reuniao_id: "hora-nula", hora: null },
    { ...sameDay, reuniao_id: "hora-invalida", hora: "24:00" },
  ];
  mocks.getPendingReports.mockResolvedValueOnce({ items, page: 1, page_size: 100 });
  await act(async () => root.render(<DashboardPanel {...props("token-a")} />));
  await flush();

  const date = "Líder Fictício · reunião em 23 de dezembro de 2026";
  const buttons = [...container.querySelectorAll(".cc-today-row")];
  expect(buttons).toHaveLength(items.length);
  expect(buttons.map((button) => button.querySelector(".cc-today-meta")!.textContent))
    .toEqual([`${date} às 19:30`, `${date} às 20:30`, `${date} às 00:00`, date, date, date]);
  expect(buttons[1]!.textContent).toContain("Ver relatórios");
});
