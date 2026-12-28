// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchReports } from "@/lib/reports-api";
import { fetchWeeklyCoverage } from "@/lib/weekly-coverage-api";
import { RelatoriosScreen } from "./RelatoriosScreen";

const mock = vi.hoisted(() => ({ fetch: vi.fn(), auth: { token: "ficticio", expireSession: vi.fn() } }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => mock.auth }));
vi.mock("@/lib/dashboard-api", async (original) => ({ ...await original<object>(), authedFetch: mock.fetch }));

const week = "2026-W53";
const row = {
  id: "e680fa5a-4863-40dd-b55e-7b2134669d24", celulaId: "alfa", celulaNome: "Alfa",
  semana: week, status: "pendente", dataReuniao: "2026-12-28", observacoes: null,
};
const base = { semana: week, sem_reuniao: [], reunioes: [] };
const snapshot = (status: string) => ({
  celula_id: "alfa", celula_nome: "Alfa",
  reuniao: { reuniao_id: row.id, data: row.dataReuniao, status },
});
const page = (items: unknown[], total = items.length) => ({ items, total, page: 1, pageSize: 1 });
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", () => { throw new Error("Rede bloqueada"); });
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-28T23:00:00Z"));
  mock.fetch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("separa declarações e conflitos, incluindo ocorrência cancelada fora do legado", async () => {
  mock.fetch.mockImplementation((_token, path: string) => Response.json(path.includes("weekly-coverage") ? {
    ...base,
    ausencias_declaradas: [{ celula_id: "declarada", celula_nome: "Declarada fictícia" }],
    conflitos: [{ celula_id: "beta", celula_nome: "Beta", motivos: ["coexistencia_com_reuniao"] }],
    reunioes: [{
      celula_id: "beta", celula_nome: "Beta",
      reuniao: { reuniao_id: "cancelada", data: row.dataReuniao,
        status: "enviado", cancelada: true, inconsistencia: "cancelada_com_envio" },
    }],
  } : page([row])));
  await act(() => root.render(<RelatoriosScreen />));
  expect(host.textContent).toContain("Ausências declaradas");
  expect(host.textContent).toContain("Declarada fictícia");
  expect(host.textContent).toContain("Declaração e reunião registradas na mesma semana");
  expect(host.textContent).toContain("Reunião cancelada com envio registrado");
  expect(host.querySelector(".reports-received")?.textContent).toContain("0 de 1");
});

it.each([["pendente", "enviado"], ["recebido", "pendente"]])(
  "separa legado %s e cobertura %s dos totais de situação e protege o modal", async (legacy, coverage) => {
    mock.fetch.mockImplementation((_token, path: string) => Response.json(path.includes("weekly-coverage")
      ? { ...base, reunioes: [snapshot(coverage)] }
      : page([{ ...row, status: legacy, observacoes: "Observação fictícia" }])));
    await act(() => root.render(<RelatoriosScreen />));
    expect(host.querySelector(".reports-pending")?.textContent).toContain("0 reuniões");
    expect(host.querySelector(".reports-received")?.textContent).toContain("0 de 1");
    expect(host.querySelector(".reports-received")?.textContent).not.toContain("Nenhum relatório recebido ainda");
    const button = [...host.querySelectorAll("button")].find((item) => item.textContent?.includes("Alfa"));
    expect(button?.textContent).toContain("Situação divergente");
    await act(() => button?.click());
    const dialog = document.querySelector('[role="dialog"]') ?? document.querySelector("dialog");
    expect(dialog?.textContent).toContain("Situação divergente");
    expect(dialog?.textContent).not.toMatch(/Observação fictícia|Relatório ainda não enviado/);
  },
);

it("rejeita página vazia antes do total e preserva zero legítimo", async () => {
  mock.fetch.mockResolvedValueOnce(Response.json(page([row], 2)))
    .mockResolvedValueOnce(Response.json(page([], 2)));
  await expect(fetchReports("ficticio", week, 1)).rejects.toThrow(/incompletos/);
  expect(mock.fetch).toHaveBeenCalledTimes(2);
  mock.fetch.mockResolvedValueOnce(Response.json(page([])));
  await expect(fetchReports("ficticio", week, 1)).resolves.toMatchObject({ items: [], total: 0 });
});

it.each([
  { ausencias_declaradas: null },
  { ausencias_declaradas: [{ celula_id: "x" }] },
  { conflitos: [{ celula_id: "x", celula_nome: "X", motivos: ["desconhecido"] }] },
  { reunioes: [{ reuniao: { ...snapshot("enviado").reuniao, cancelada: "sim" } }] },
])("rejeita extensão inválida da cobertura %#", async (extension) => {
  mock.fetch.mockResolvedValueOnce(Response.json({ ...base, ...extension }));
  await expect(fetchWeeklyCoverage("ficticio", week, new AbortController().signal)).rejects.toThrow();
});

it("exige confirmação vigente das duas fontes para reabrir detalhe após divergência", async () => {
  const sent = { ...base, reunioes: [snapshot("enviado")] };
  const received = { ...row, status: "recebido", observacoes: "Detalhe protegido fictício" };
  const other = { ...received, id: "outro", celulaNome: "Outro", observacoes: "Detalhe comum fictício" };
  let weekly = () => Promise.resolve(Response.json({ ...base, reunioes: [snapshot("pendente")] }));
  let legacy = () => Promise.resolve(Response.json(page([received, other])));
  mock.fetch.mockImplementation((_token, path: string) => path.includes("weekly-coverage") ? weekly() : legacy());
  const tick = () => act(async () => { vi.advanceTimersByTime(60_000); });
  const dialog = () => document.querySelector('[role="dialog"], dialog');
  const open = async (text: string) => {
    const button = [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(text));
    expect(button).toBeDefined();
    await act(() => button?.click());
  };
  const close = () => act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  const expectProtected = () => {
    expect(dialog()?.textContent).toContain("Situação divergente");
    expect(dialog()?.textContent).not.toContain("Detalhe protegido fictício");
  };

  await act(() => root.render(<RelatoriosScreen />));
  await open("Ver relatório"); // O relatório comum continua disponível.
  expect(dialog()?.textContent).toContain("Detalhe comum fictício");
  await close();
  await open("Alfa");
  expectProtected();

  weekly = () => Promise.resolve(Response.json(base));
  await tick();
  expectProtected();
  await close();
  await open("Alfa");
  expectProtected();

  for (const status of [404, 403]) {
    weekly = () => Promise.resolve(Response.json({}, { status }));
    await tick();
    expectProtected();
  }

  let oldCoverage!: (response: Response) => void;
  weekly = () => new Promise((resolve) => { oldCoverage = resolve; });
  await tick();
  weekly = () => Promise.resolve(Response.json(base));
  await tick();
  await act(() => oldCoverage(Response.json(sent)));
  expectProtected();

  weekly = () => Promise.resolve(Response.json(sent));
  legacy = () => Promise.resolve(Response.json(page([], 2)));
  await tick();
  expectProtected();
  expect(host.textContent).toContain("relatórios incompletos");
  legacy = () => Promise.resolve(Response.json({}, { status: 403 }));
  await tick();
  expectProtected();

  let oldLegacy!: (response: Response) => void;
  legacy = () => new Promise((resolve) => { oldLegacy = resolve; });
  await tick();
  await tick();
  await act(() => oldLegacy(Response.json(page([received, other]))));
  expectProtected();

  legacy = () => Promise.resolve(Response.json(page([received, other])));
  await tick();
  expect(dialog()?.textContent).toContain("Detalhe protegido fictício");
  weekly = () => Promise.resolve(Response.json(base));
  await tick();
  expectProtected();

  await open("Histórico");
  expect(dialog()).toBeNull();
  await open("Semana atual");
  await open("Alfa");
  expectProtected();
  try {
    mock.auth.token = "segunda-sessao";
    legacy = () => Promise.resolve(Response.json(page([])));
    await act(() => root.render(<RelatoriosScreen />));
    expect(dialog()).toBeNull();
    expect(host.textContent).not.toContain("Alfa");
  } finally {
    mock.auth.token = "ficticio";
  }
});

it("distingue a lacuna da semana dos demais estados e descarta a sessão anterior", async () => {
  const gap = { celula_id: "lacuna", celula_nome: "Célula com lacuna" };
  const unknown = { ...base, historico_agenda_desconhecido: [gap] };
  let coverage: unknown = unknown;
  let legacy = page([]);
  let delayed: Promise<Response> | undefined;
  mock.fetch.mockImplementation((token, path: string) => {
    if (!path.includes("weekly-coverage")) return Response.json(legacy);
    if (token !== "ficticio") return Response.json({ ...base, historico_agenda_desconhecido: [] });
    return delayed ?? Response.json(coverage);
  });
  const render = () => act(() => root.render(<RelatoriosScreen />));
  const tick = () => act(() => { vi.advanceTimersByTime(60_000); });
  const linhas = () => [...host.querySelectorAll(".reports-coverage .list-row")].map((linha) => linha.textContent);
  await render();
  // O servidor responde assim para toda célula sem reunião: é a lista, não um defeito.
  expect(linhas()).toEqual([gap.celula_nome]);
  expect(host.querySelector(".reports-coverage .count")?.textContent).toBe("· 1 célula");
  expect(host.textContent).not.toMatch(/Histórico de agenda|Não foi possível|W53/);
  expect(host.textContent).not.toMatch(/Nenhuma célula sem reunião|Sem horário|Atrasado/);
  expect([...host.querySelectorAll("button")].map((button) => button.textContent)).not.toContain("Declarar ausência");

  coverage = {
    ...unknown,
    sem_reuniao: [{ celula_id: "indefinida", celula_nome: "Célula sem horário", agenda: {
      data_prevista: null, horario_indefinido: true,
    } }],
    reunioes: [snapshot("pendente")],
    ausencias_declaradas: [{ celula_id: "declarada", celula_nome: "Ausência fictícia" }],
    conflitos: [{ celula_id: "conflito", celula_nome: "Conflito fictício", motivos: ["duplicidade"] }],
  };
  legacy = page([row]);
  await tick();
  expect(linhas()).toEqual(["Célula sem horárioSem horário", gap.celula_nome]);
  expect(host.querySelector(".reports-coverage .count")?.textContent).toBe("· 2 células");
  expect(host.textContent).toContain("Ausência fictícia");
  expect(host.textContent).toContain("Conflito fictício");
  expect(host.querySelector(".reports-pending .pill")?.textContent).toBe("Pendente");

  let finish!: (response: Response) => void;
  delayed = new Promise((resolve) => { finish = resolve; });
  await tick();
  try {
    mock.auth.token = "outra";
    legacy = page([]);
    await render();
    await act(() => finish(Response.json(unknown)));
    expect(host.textContent).not.toContain(gap.celula_nome);
    expect(host.textContent).toContain("Nenhuma célula sem reunião registrada.");
  } finally {
    mock.auth.token = "ficticio";
  }
});

it.each([null, [{ celula_id: "lacuna" }]])("rejeita histórico de agenda malformado %#", async (value) => {
  mock.fetch.mockResolvedValueOnce(Response.json({ ...base, historico_agenda_desconhecido: value }));
  await expect(fetchWeeklyCoverage("ficticio", week, new AbortController().signal)).rejects.toThrow(/Histórico de agenda/);
});

it("mantém a lista do servidor publicado quando a cobertura semanal não existe", async () => {
  mock.fetch.mockImplementation((_token, path: string) => path.includes("weekly-coverage")
    ? Response.json({ detail: "Not Found" }, { status: 404 })
    : Response.json(page([row])));

  await act(() => root.render(<RelatoriosScreen />));

  expect(host.textContent).toContain("Alfa");
  expect(host.textContent).toContain("A lista de células sem reunião registrada ainda não está disponível.");
  expect(host.textContent).not.toContain("Nenhuma célula sem reunião registrada");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector('button[aria-label*="Alfa"]')).not.toBeNull();
});

it.each([
  [[], "Ainda não recebidos· 0 reuniõesNenhum relatório pendente.", "· 1 de 1 reunião"],
  [["a"], "Ainda não recebidos· 1 reunião", "· 1 de 2 reuniões"],
  [["a", "b"], "Ainda não recebidos· 2 reuniões", "· 1 de 3 reuniões"],
])("conta as reuniões com o plural certo: %j", async (faltam, pendentes, recebidos) => {
  mock.fetch.mockImplementation((_token, path: string) => Response.json(path.includes("weekly-coverage")
    ? base
    : page([{ ...row, id: "chegou", status: "recebido" }, ...faltam.map((id) => ({ ...row, id }))])));

  await act(() => root.render(<RelatoriosScreen />));

  expect(host.querySelector(".reports-pending")?.textContent?.trim().startsWith(pendentes)).toBe(true);
  expect(host.querySelector(".reports-received .count")?.textContent).toBe(recebidos);
});

it("com relatório divergente, não diz que nada está pendente", async () => {
  mock.fetch.mockImplementation((_token, path: string) => Response.json(path.includes("weekly-coverage")
    ? { ...base, reunioes: [snapshot("enviado")] }
    : page([row])));

  await act(() => root.render(<RelatoriosScreen />));

  expect(host.querySelector(".reports-pending")?.textContent).toContain("Nenhum relatório a exibir nesta lista.");
});
