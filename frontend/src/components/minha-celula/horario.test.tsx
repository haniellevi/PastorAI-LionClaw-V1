// @vitest-environment jsdom
/** Horário nos formulários do líder: o relógio do aparelho, porque o teclado de números do iPhone não tem dois-pontos. */
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ create: vi.fn(), plan: vi.fn() }));
vi.mock("@/lib/cell-requests-api", () => ({ createRequest: mocks.create, CellRequestConflictError: class extends Error {} }));
vi.mock("@/lib/cell-meetings-api", () => ({ planMeeting: mocks.plan }));
vi.mock("@/lib/contacts-api", () => ({ fetchContacts: async () => ({ items: [] }) }));

import { MultiplicationRequestModal } from "./MultiplicationRequestModal";
import { PlanMeetingModal } from "./PlanMeetingModal";
import { SensitiveFieldRequestModal } from "./SensitiveFieldRequestModal";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const comuns = { token: "tok", cellId: "celula", onClose: vi.fn(), onToast: vi.fn() };
const members = [{ pessoa_id: "marta", nome: "Marta Membro", papel: "membro", ativo: true }];

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function campo(rotulo: string): HTMLInputElement {
  const label = [...container.querySelectorAll("label")].find((item) => item.textContent === rotulo)!;
  return container.querySelector<HTMLInputElement>(`[id="${label.htmlFor}"]`)!;
}
async function preencher(rotulo: string, valor: string) {
  const alvo = campo(rotulo);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(alvo), "value")!.set!.call(alvo, valor);
    alvo.dispatchEvent(new Event(alvo.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}

it.each<[string, ReactElement, string, Record<string, string>, () => unknown]>([
  [
    "Alterar horário",
    <SensitiveFieldRequestModal {...comuns} key="a" tipo="alterar_horario" members={members} onCreated={vi.fn()} />,
    "Novo horário",
    {},
    () => mocks.create.mock.calls[0]?.[1].payload_proposto,
  ],
  [
    "Planejar reunião",
    <PlanMeetingModal {...comuns} key="b" onPlanned={vi.fn()} />,
    "Horário (opcional)",
    { Data: "2027-01-10" },
    () => ({ horario: mocks.plan.mock.calls[0]?.[1].hora }),
  ],
  [
    "Solicitar multiplicação",
    <MultiplicationRequestModal {...comuns} key="c" members={members} onCreated={vi.fn()} />,
    "Horário (opcional)",
    { "Nome da nova célula": "Célula Esperança", "Novo líder": "marta" },
    () => mocks.create.mock.calls[0]?.[1].payload_proposto,
  ],
])("%s: abre o relógio do aparelho e manda HH:MM", async (_nome, janela, rotulo, outros, enviado) => {
  await act(async () => root.render(janela));
  expect(campo(rotulo).type).toBe("time");

  for (const [nome, valor] of Object.entries(outros)) await preencher(nome, valor);
  await preencher(rotulo, "19:30");
  await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());

  expect(enviado()).toMatchObject({ horario: "19:30" });
});
