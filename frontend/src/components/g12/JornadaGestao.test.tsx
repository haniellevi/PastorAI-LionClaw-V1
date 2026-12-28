// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { G12Screen } from "./G12Screen";

const mocks = vi.hoisted(() => ({
  token: "sessao-a",
  user: { appUserId: "conta-a", churchId: "igreja-a", roles: ["pastor"] },
  mover: vi.fn(),
  definir: vi.fn(),
  expire: vi.fn(),
  buscar: vi.fn(),
  arvore: vi.fn(),
}));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ token: mocks.token, expireSession: mocks.expire, user: mocks.user }),
}));
vi.mock("@/lib/g12-api", async load => ({
  ...(await load<typeof import("@/lib/g12-api")>()),
  fetchDescendencias: mocks.arvore,
  buscarJornada: mocks.buscar,
  moverNaJornada: mocks.mover,
  definirLiderMinisterial: mocks.definir,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

it.each(["token", "conta"] as const)(
  "troca de %s descarta a busca antiga e limpa a seleção", async field => {
  mocks.token = "sessao-a";
  mocks.user = { appUserId: "conta-a", churchId: "igreja-a", roles: ["pastor"] };
  mocks.buscar.mockReset();
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  mocks.arvore.mockResolvedValue([]);
  let responder!: (value: { id: string; nome: string }[]) => void;
  mocks.buscar.mockReturnValue(new Promise(resolve => { responder = resolve; }));
  try {
    await act(async () => root.render(<G12Screen />));
    const form = el.querySelector("form")!;
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    const signal = mocks.buscar.mock.calls[0]![3] as AbortSignal;
    if (field === "token") mocks.token = "sessao-b";
    else mocks.user = { ...mocks.user, appUserId: "conta-b" };
    await act(async () => root.render(<G12Screen />));
    expect(signal.aborted).toBe(true);
    await act(async () => responder([{ id: "pessoa-ficticia", nome: "Pessoa da sessão antiga" }]));
    expect(el.textContent).not.toContain("Pessoa da sessão antiga");
  } finally {
    act(() => root.unmount());
    el.remove();
  }
});

it.each([
  { appUserId: "conta-b" },
  { churchId: "igreja-b" },
  { roles: ["admin"] },
])("descarta formulário e gravação em voo ao trocar o escopo %j", async change => {
  mocks.token = "token-constante";
  mocks.user = { appUserId: "conta-a", churchId: "igreja-a", roles: ["pastor"] };
  mocks.arvore.mockReset().mockResolvedValueOnce([{ id: "a", nome: "Árvore antiga", tipo: null, children: [] }])
    .mockResolvedValue([{ id: "b", nome: "Árvore atual", tipo: null, children: [] }]);
  mocks.buscar.mockReset().mockResolvedValueOnce([{ id: "a", nome: "Pessoa antiga" }])
    .mockResolvedValue([{ id: "b", nome: "Pessoa atual" }]);
  let concluir!: (value: { etapa: string }) => void;
  mocks.mover.mockReset().mockReturnValueOnce(new Promise(resolve => { concluir = resolve; }))
    .mockResolvedValue({ etapa: "discipular" });
  const el = document.createElement("div");
  const root = createRoot(el);
  const render = () => act(async () => root.render(<G12Screen />));
  const buscar = () => act(async () => el.querySelector("form")!.dispatchEvent(
    new Event("submit", { bubbles: true, cancelable: true }),
  ));
  const selecionar = (id: string) => act(async () => {
    const select = el.querySelector("select")!;
    select.value = id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const salvar = () => act(async () => {
    const etapa = el.querySelectorAll("select")[1]!;
    etapa.value = "discipular";
    etapa.dispatchEvent(new Event("change", { bubbles: true }));
    [...el.querySelectorAll("button")].find(button => button.textContent === "Salvar etapa")!.click();
  });
  try {
    await render();
    expect(el.textContent).toContain("Árvore antiga");
    await buscar();
    await selecionar("a");
    await salvar();
    const signal = mocks.mover.mock.calls[0]![3] as AbortSignal;

    mocks.user = { ...mocks.user, ...change };
    await render();
    expect(signal.aborted).toBe(true);
    expect(el.textContent).not.toMatch(/Árvore antiga|Pessoa antiga|Salvar etapa/);
    expect(mocks.buscar).toHaveBeenCalledTimes(1);
    expect(mocks.mover).toHaveBeenCalledTimes(1);
    await act(async () => concluir({ etapa: "enviar" }));
    expect(el.textContent).not.toContain("Etapa atualizada");
    expect(mocks.arvore).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain("Árvore atual");

    await buscar();
    await selecionar("b");
    await salvar();
    expect(mocks.mover.mock.calls.map(call => call[1])).toEqual(["a", "b"]);
    expect(el.textContent).toContain("Etapa atualizada");
  } finally {
    await act(async () => root.unmount());
  }
});

it("troca leitura ampla por restrita sem reter árvore ou aceitar resposta atrasada", async () => {
  mocks.user = { appUserId: "conta-a", churchId: "igreja-a", roles: ["lider_g12"] };
  let responder!: (value: unknown[]) => void;
  mocks.arvore.mockReset().mockReturnValueOnce(new Promise(resolve => { responder = resolve; }))
    .mockResolvedValue([{ id: "restrita", nome: "Rede restrita", tipo: null, children: [] }]);
  const el = document.createElement("div");
  const root = createRoot(el);
  try {
    await act(async () => root.render(<G12Screen />));
    const signal = mocks.arvore.mock.calls[0]![2] as AbortSignal;
    mocks.user = { ...mocks.user, roles: ["lider_celula"] };
    await act(async () => root.render(<G12Screen />));
    expect(signal.aborted).toBe(true);
    await act(async () => responder([{ id: "ampla", nome: "Rede ampla", tipo: null, children: [] }]));
    expect(el.textContent).toContain("Rede restrita");
    expect(el.textContent).not.toContain("Rede ampla");
  } finally {
    await act(async () => root.unmount());
  }
});

it("carrega etapa da pessoa e informa busca vazia de líder", async () => {
  mocks.token = "sessao-a";
  mocks.user = { appUserId: "conta-a", churchId: "igreja-a", roles: ["pastor"] };
  mocks.arvore.mockResolvedValue([]);
  mocks.buscar.mockReset().mockResolvedValueOnce([{ id: "a", nome: "Pessoa", etapa: "enviar", lider_id: null }])
    .mockResolvedValueOnce([{ id: "a", nome: "Pessoa", etapa: "enviar", lider_id: null }]);
  const el = document.createElement("div");
  const root = createRoot(el);
  try {
    await act(async () => root.render(<G12Screen />));
    await act(async () => el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    const pessoa = el.querySelector("select")!;
    await act(async () => { pessoa.value = "a"; pessoa.dispatchEvent(new Event("change", { bubbles: true })); });
    const etapa = el.querySelectorAll("select")[1]!;
    const salvar = [...el.querySelectorAll("button")].find(b => b.textContent === "Salvar etapa")!;
    expect(etapa.value).toBe("enviar");
    expect(pessoa.textContent).toContain("Pessoa · Enviar");
    expect(salvar.disabled).toBe(true);
    await act(async () => { etapa.value = "discipular"; etapa.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(salvar.disabled).toBe(false);
    await act(async () => el.querySelectorAll("form")[1]!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(el.querySelector('[role="status"]')?.textContent).toContain("Nenhum líder disponível nesta busca");
  } finally { await act(async () => root.unmount()); }
});

it("recusa e confirma etapa junto à ação, limpando o aviso ao trocar de pessoa", async () => {
  mocks.token = "sessao-a";
  mocks.user = { appUserId: "conta-a", churchId: "igreja-a", roles: ["pastor"] };
  mocks.arvore.mockResolvedValue([]);
  mocks.buscar.mockReset().mockResolvedValue([
    { id: "a", nome: "Pessoa A", etapa: "discipular", lider_id: null },
    { id: "b", nome: "Pessoa B", etapa: "enviar", lider_id: null },
  ]);
  mocks.mover.mockReset().mockRejectedValueOnce(new Error("Recusa fictícia")).mockResolvedValueOnce({ etapa: "enviar" });
  const el = document.createElement("div");
  const root = createRoot(el);
  const escolher = async (select: HTMLSelectElement, value: string) => act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  try {
    await act(async () => root.render(<G12Screen />));
    await act(async () => el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await escolher(el.querySelector("select")!, "a");
    await escolher(el.querySelectorAll("select")[1]!, "enviar");
    const botao = [...el.querySelectorAll("button")].find(b => b.textContent === "Salvar etapa")!;
    await act(async () => botao.click());
    expect(botao.parentElement?.querySelector('[role="alert"]')?.textContent).toBe("Recusa fictícia");
    await act(async () => botao.click());
    expect(botao.parentElement?.querySelector('[role="status"]')?.textContent).toBe("Etapa atualizada.");
    expect(botao.disabled).toBe(true);
    await escolher(el.querySelector("select")!, "b");
    expect(el.textContent).not.toContain("Etapa atualizada.");
  } finally { await act(async () => root.unmount()); }
});
