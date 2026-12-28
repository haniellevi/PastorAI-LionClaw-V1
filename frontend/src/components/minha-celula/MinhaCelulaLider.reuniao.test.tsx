// @vitest-environment jsdom
/** A tela abre na reunião que ainda deve relatório, a mesma que o botão de Hoje conta. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const estado = vi.hoisted(() => ({ authedFetch: vi.fn(), expire: vi.fn(), reunioes: [] as unknown[] }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ token: "fake", expireSession: estado.expire }) }));
vi.mock("@/lib/dashboard-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/dashboard-api")>()),
  authedFetch: estado.authedFetch,
}));
vi.mock("@/lib/cells-api", () => ({
  getMyLedCells: async () => [{ id: "c1", nome: "Célula sintética" }],
  getCellMembers: async () => ({ members: [] }),
  listReunioes: async () => estado.reunioes,
  fetchCellDetail: async () => ({ nome: "Célula sintética", diaReuniao: null, horario: null, coberturaEspiritual: null }),
}));
vi.mock("./MeetingReportForm", () => ({ MeetingReportForm: ({ reuniaoId }: { reuniaoId: string }) => <p>Relatório de {reuniaoId}</p> }));

import { MinhaCelulaLider } from "./MinhaCelulaLider";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;

const reuniao = (id: string, data: string, status = "planejada") => ({ id, celulaId: "c1", data, hora: "19:30", tema: null, status });

async function abrir(resposta: () => Promise<Response>) {
  estado.authedFetch.mockImplementation((_token: string, path: string) =>
    path.startsWith("/dashboard/today-reports") ? resposta() : Promise.resolve(Response.json({}, { status: 404 })));
  await act(async () => root.render(<MinhaCelulaLider />));
  return container.querySelector<HTMLSelectElement>("#reuniao-picker")!.value;
}

beforeEach(() => {
  // A mais nova vem primeiro, como o servidor devolve: a primeira ainda nem aconteceu.
  estado.reunioes = [
    reuniao("quinta-que-vem", "2026-12-31"),
    reuniao("domingo-cancelada", "2026-12-27", "cancelada"),
    reuniao("sabado-atrasada", "2026-12-26"),
    reuniao("segunda-atrasada", "2026-12-21"),
    reuniao("enviada", "2026-12-14"),
  ];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("abre na reunião mais recente que ainda deve relatório, não na que ainda vai acontecer", async () => {
  const aberta = await abrir(async () => Response.json({
    total: 3, pendentes: 2, atrasados: 2, sem_horario: 1,
    items: [
      { reuniao_id: "segunda-atrasada", data: "2026-12-21", status: "atrasado" },
      { reuniao_id: "sabado-atrasada", data: "2026-12-26", status: "atrasado" },
      { reuniao_id: "de-outra-celula", data: "2026-12-27", status: "horario_indefinido" },
    ],
  }));

  expect(aberta).toBe("sabado-atrasada");
  expect(container.textContent).toContain("Relatório de sabado-atrasada");
});

it("com todos os relatórios enviados, abre na primeira da lista, como antes", async () => {
  expect(await abrir(async () => Response.json({ total: 0, pendentes: 0, atrasados: 0, sem_horario: 0, items: [] }))).toBe("quinta-que-vem");
});

it.each([
  ["o servidor recusa", async () => Response.json({ detail: "Acesso restrito" }, { status: 403 })],
  ["a conexão cai", async () => { throw new TypeError("Failed to fetch"); }],
] as const)("se %s, a tela abre assim mesmo, sem erro", async (_caso, resposta) => {
  expect(await abrir(resposta)).toBe("quinta-que-vem");
  expect(container.querySelector('[role="alert"]')).toBeNull();
});
