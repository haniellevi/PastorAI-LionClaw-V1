// @vitest-environment jsdom
/** Área Solicitações do líder: quem abre ou fecha os pedidos é o servidor, não as chaves antigas. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const estado = vi.hoisted(() => ({ escondidas: new Set<string>(), servidorAberto: true, expire: vi.fn() }));
vi.mock("@/lib/hidden-features", () => ({ isHidden: (parte: string) => estado.escondidas.has(parte) }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ token: "fake", expireSession: estado.expire }) }));
vi.mock("@/lib/cells-api", () => ({
  getMyLedCells: async () => [{ id: "c1", nome: "Célula sintética" }],
  getNextMeeting: async () => ({ meeting: null }),
  getCellMembers: async () => ({ members: [] }),
  listReunioes: async () => [],
  fetchCellDetail: async () => ({ nome: "Célula sintética", diaReuniao: null, horario: null, coberturaEspiritual: null }),
}));
vi.mock("@/lib/today-reports-api", () => ({ fetchPendingReportMeetingIds: async () => new Set() }));
vi.mock("../enviar/PedidosLideranca", () => ({
  // Como o componente real: sem o "sim" do servidor, não desenha nada.
  PedidosLideranca: ({ abertura, nomeacao, cellId }: { abertura?: boolean; nomeacao?: boolean; cellId: string }) =>
    estado.servidorAberto && (abertura || nomeacao)
      ? <p>{abertura ? "Abrir célula " : ""}{nomeacao ? `Nomear líder em ${cellId} ` : ""}</p> : null,
}));
vi.mock("./MyRequestsList", () => ({ MyRequestsList: () => <p>Lista dos meus pedidos</p> }));

import { MinhaCelulaLider } from "./MinhaCelulaLider";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;

async function abrirArea(nome: string): Promise<string> {
  const aba = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((item) => item.textContent === nome)!;
  await act(async () => aba.click());
  return container.querySelector('[role="tabpanel"]')!.textContent ?? "";
}

beforeEach(async () => {
  // Como o painel vai ao ar hoje: chaves antigas de pedido escondidas.
  estado.escondidas = new Set(["pedidoAbrirCelula", "pedidoNomearLider"]);
  estado.servidorAberto = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("servidor fechado: Solicitações mostra só os pedidos do líder, e multiplicação continua em Dados da célula", async () => {
  estado.servidorAberto = false;
  await act(async () => root.render(<MinhaCelulaLider />));
  expect(await abrirArea("Solicitações")).toBe("Lista dos meus pedidos");
  const dados = await abrirArea("Dados da célula");
  for (const pedido of ["Alterar dia", "Alterar horário", "Alterar endereço", "Alterar anfitrião", "Alterar auxiliar", "Solicitar multiplicação"]) {
    expect(dados).toContain(pedido);
  }
});

it.each([
  ["as duas", ["pedidoAbrirCelula", "pedidoNomearLider"]],
  ["só a de abertura", ["pedidoAbrirCelula"]],
  ["só a de nomeação", ["pedidoNomearLider"]],
])("as chaves antigas não escondem nada (%s): abertura e nomeação da própria célula", async (_nome, chaves) => {
  estado.escondidas = new Set(chaves);
  await act(async () => root.render(<MinhaCelulaLider />));
  expect(await abrirArea("Solicitações")).toBe("Abrir célula Nomear líder em c1 Lista dos meus pedidos");
});
