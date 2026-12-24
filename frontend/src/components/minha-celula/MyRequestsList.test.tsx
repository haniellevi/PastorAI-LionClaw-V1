// @vitest-environment jsdom
/** Pedido devolvido pela Central: o Reenviar some junto com o formulário que ele abriria. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ list: vi.fn(), cancel: vi.fn(), resubmit: vi.fn(), escondidas: new Set<string>() }));
vi.mock("@/lib/hidden-features", () => ({ isHidden: (parte: string) => mocks.escondidas.has(parte) }));
vi.mock("@/lib/cell-requests-api", () => ({
  listRequests: mocks.list, cancelRequest: mocks.cancel, resubmitRequest: mocks.resubmit,
}));
vi.mock("../enviar/AberturaForm", () => ({ AberturaForm: () => <p>Formulário de abertura</p> }));
vi.mock("../enviar/NomeacaoForm", () => ({ NomeacaoForm: () => <p>Formulário de nomeação</p> }));

import { MyRequestsList } from "./MyRequestsList";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;

const pedido = (tipo: string) => ({
  id: tipo, celula_id: "c1", solicitante_id: null, tipo, status: "ajuste_solicitado",
  payload_proposto: { nome_nova_celula: "Nova célula" }, observacao_central: "Reveja o pedido.", created_at: null,
});

async function abrir() {
  await act(async () => root.render(<MyRequestsList token="fake" reloadToken={0} onToast={vi.fn()} />));
}
/** Botões de cada pedido, pelo nome do pedido. */
const acoes = () => Object.fromEntries([...container.querySelectorAll(".req-item")].map((item) => [
  item.querySelector(".req-type")!.textContent!,
  [...item.querySelectorAll("button")].map((botao) => botao.textContent),
]));

beforeEach(() => {
  mocks.escondidas.clear();
  mocks.resubmit.mockReset().mockResolvedValue({});
  mocks.cancel.mockReset().mockResolvedValue({});
  mocks.list.mockReset().mockResolvedValue({ items: ["nomear_lider", "abrir_celula", "multiplicacao"].map(pedido) });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("com os dois formulários escondidos, sobra Cancelar; multiplicação segue reenviando", async () => {
  mocks.escondidas.add("pedidoNomearLider").add("pedidoAbrirCelula");
  await abrir();
  expect(acoes()).toEqual({
    "Nomeação de líder": ["Cancelar"],
    "Abertura de célula": ["Cancelar"],
    "Multiplicação": ["Reenviar", "Cancelar"],
  });
  await act(async () => [...container.querySelectorAll("button")].find((botao) => botao.textContent === "Reenviar")!.click());
  expect(mocks.resubmit).toHaveBeenCalledWith("fake", "multiplicacao", { nome_nova_celula: "Nova célula" });
  expect(container.textContent).not.toContain("Formulário de");
});

it("devolvidos, Reenviar abre o formulário de cada um", async () => {
  await abrir();
  const reenviar = (indice: number) =>
    act(async () => container.querySelectorAll(".req-item")[indice]!.querySelector("button")!.click());
  await reenviar(0);
  expect(container.textContent).toContain("Formulário de nomeação");
  await reenviar(1);
  expect(container.textContent).toContain("Formulário de abertura");
  expect(mocks.resubmit).not.toHaveBeenCalled();
});
