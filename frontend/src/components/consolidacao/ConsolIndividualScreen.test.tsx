// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const estado = vi.hoisted(() => ({ escondidas: new Set<string>(["universidadeVida"]) }));

vi.mock("@/lib/hidden-features", () => ({
  isHidden: (parte: string) => estado.escondidas.has(parte),
}));

vi.mock("./AssignmentPanel", () => ({ AssignmentPanel: () => null }));
vi.mock("./DecisionModal", () => ({ DecisionModal: () => null }));
vi.mock("./TrackModal", () => ({ TrackModal: () => null }));
vi.mock("./useConsolidation", () => ({
  useConsolidation: () => ({
    roles: ["admin"],
    token: "tok",
    selfId: "u-1",
    people: [],
    contacts: [],
    cells: [],
    team: [],
    loading: false,
    loaded: true,
    loadingMore: false,
    hasMore: false,
    pipelineTotal: 0,
    error: null,
    supportError: null,
    storeVersion: 0,
    now: Date.now(),
    decisionOpen: false,
    decisionPessoa: null,
    decisionBusy: false,
    decisionError: null,
    trackContact: null,
    trackBusy: false,
    trackError: null,
    toast: null,
    sessionFor: () => undefined,
    consolidadorName: () => null,
    openDecision: vi.fn(),
    closeDecision: vi.fn(),
    handleLaunch: vi.fn(),
    openTrack: vi.fn(),
    closeTrack: vi.fn(),
    handleConfirm: vi.fn(),
    handleConclude: vi.fn(),
    reload: vi.fn(),
    loadMore: vi.fn(),
    expireSession: vi.fn(),
  }),
}));

import { ConsolIndividualScreen } from "./ConsolIndividualScreen";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  estado.escondidas = new Set(["universidadeVida"]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("com Universidade da Vida escondida, a nota da trilha não cita a Universidade da Vida", async () => {
  await act(async () => root.render(<ConsolIndividualScreen />));
  const nota = container.querySelector(".lock-note")?.textContent?.replace(/\s+/g, " ").trim();
  expect(nota).toBe("Concluídas todas as visitas, a pessoa é marcada como consolidada individual no registro.");
  expect(container.textContent).not.toContain("Universidade da Vida");
});

it("quando Universidade da Vida volta, a nota volta a mencionar a indisponibilidade de turmas", async () => {
  estado.escondidas.clear();
  await act(async () => root.render(<ConsolIndividualScreen />));
  const nota = container.querySelector(".lock-note")?.textContent?.replace(/\s+/g, " ").trim();
  expect(nota).toBe(
    "Concluídas todas as visitas, a pessoa é marcada como consolidada individual no registro. A gestão de turmas da Universidade da Vida ainda está indisponível.",
  );
});
