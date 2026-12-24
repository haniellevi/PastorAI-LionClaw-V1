// @vitest-environment jsdom
/** Marca do Reencontro na ficha da pessoa: só o administrador, sempre com confirmação. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionExpiredError } from "@/lib/api";
import type { Contact } from "@/lib/contacts-api";

const m = vi.hoisted(() => ({
  roles: ["admin"] as string[],
  expire: vi.fn(),
  lista: vi.fn(),
  salvar: vi.fn(),
}));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ token: "fake", user: { roles: m.roles }, expireSession: m.expire }),
}));
vi.mock("@/lib/contacts-api", async (original) => ({
  ...(await original<typeof import("@/lib/contacts-api")>()),
  fetchContactsPage: m.lista,
  updateContact: m.salvar,
}));
vi.mock("@/lib/dashboard-api", async (original) => ({
  ...(await original<typeof import("@/lib/dashboard-api")>()),
  fetchCells: async () => ({ items: [], page: 1, pageSize: 100, total: 0 }),
}));
vi.mock("./VisitCellSuggestions", () => ({ VisitCellSuggestions: () => null }));
// O painel de avaliação só mostra aqui quantas vezes a tela pediu para ele reler.
vi.mock("../enviar/AvaliacaoPanel", () => ({
  AvaliacaoPanel: ({ reloadToken }: { reloadToken?: number }) => (
    <section aria-label="Avaliação de aptidão à liderança">leitura {reloadToken}</section>
  ),
}));

const { ApiError } = await import("@/lib/dashboard-api");
const { ContatosScreen } = await import("./ContatosScreen");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const base: Contact = {
  id: "synthetic", nome: "Paula Teste", telefone: "5500000000000", email: null, genero: null, tipo: "membro",
  etapa: "discipular", subetapa: null, acompanhamento: null, semInteresse: false, semInteresseMotivo: null,
  presencasCelula: 1, aceitouJesus: true, celulaId: null, liderId: null, aptoLider: false, liderDeCelula: false,
  arquivada: false,
};

let container: HTMLDivElement;
let root: Root;
/** O que o servidor tem gravado: a lista relê daqui. */
let gravado: Contact;

const esperar = async () => {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
};
async function abrirFicha(pessoa: Partial<Contact> = {}) {
  gravado = { ...base, ...pessoa };
  m.lista.mockImplementation(async () => ({ items: [gravado], page: 1, pageSize: 50, total: 1 }));
  m.salvar.mockImplementation(async (_token: string, _id: string, input: Partial<Contact>) => {
    gravado = { ...gravado, ...input };
    return gravado;
  });
  await act(async () => root.render(<ContatosScreen />));
  await esperar();
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Abrir pessoa: Paula Teste"]')!.click());
  await esperar();
}
const quadro = () => container.querySelector<HTMLElement>('section[aria-label="Reencontro"]');
const dialogo = () => container.querySelector<HTMLElement>('[role="dialog"]');
const botao = (dentro: HTMLElement | null, nome: string) =>
  [...(dentro?.querySelectorAll("button") ?? [])].find((b) => b.textContent === nome);
const clicar = async (dentro: HTMLElement | null, nome: string) => {
  await act(async () => botao(dentro, nome)!.click());
  await esperar();
};

beforeEach(() => {
  m.roles = ["admin"];
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("marcar e desmarcar", () => {
  it("fica logo antes da avaliação e explica a diferença entre as duas", async () => {
    await abrirFicha();
    expect(quadro()!.nextElementSibling?.getAttribute("aria-label")).toBe("Avaliação de aptidão à liderança");
    expect(quadro()!.textContent).toContain("Não marcado");
    expect(quadro()!.textContent).toContain("É esta marca que deixa a pessoa ser escolhida como líder de célula.");
    expect(quadro()!.textContent).toContain("A avaliação de aptidão, logo abaixo, é registro pastoral e não libera ninguém.");
  });

  it("pergunta antes: cancelar não grava nada", async () => {
    await abrirFicha();
    await clicar(quadro(), "Marcar Reencontro");
    expect(dialogo()!.textContent).toContain("Paula Teste");
    expect(m.salvar).not.toHaveBeenCalled();

    await clicar(dialogo(), "Cancelar");
    expect(dialogo()).toBeNull();
    expect(m.salvar).not.toHaveBeenCalled();
    expect(quadro()!.textContent).toContain("Não marcado");
  });

  it("confirmar grava só a marca, avisa e relê a lista e a avaliação", async () => {
    await abrirFicha();
    const leituras = m.lista.mock.calls.length;
    await clicar(quadro(), "Marcar Reencontro");
    await clicar(dialogo(), "Marcar");

    expect(m.salvar.mock.calls).toEqual([["fake", "synthetic", { aptoLider: true }]]);
    expect(dialogo()).toBeNull();
    expect(container.querySelector(".toast")?.textContent).toBe("Reencontro de Paula Teste marcado.");
    expect(quadro()!.textContent).toContain("Marcado");
    expect(botao(quadro(), "Desmarcar Reencontro")).toBeDefined();
    expect(m.lista.mock.calls.length).toBe(leituras + 1);
    expect(quadro()!.nextElementSibling?.textContent).toBe("leitura 1");
  });

  it("desmarcar também pergunta e volta a mostrar que não está marcado", async () => {
    await abrirFicha({ aptoLider: true });
    await clicar(quadro(), "Desmarcar Reencontro");
    expect(dialogo()!.textContent).toContain("deixa de aparecer na escolha de líder de célula");
    expect(dialogo()!.textContent).not.toContain("continua líder");

    await clicar(dialogo(), "Desmarcar");
    expect(m.salvar.mock.calls).toEqual([["fake", "synthetic", { aptoLider: false }]]);
    expect(container.querySelector(".toast")?.textContent).toBe("Reencontro de Paula Teste desmarcado.");
    expect(quadro()!.textContent).toContain("Não marcado");
  });

  it("desmarcar quem já lidera avisa que a célula atual não muda", async () => {
    await abrirFicha({ aptoLider: true, liderDeCelula: true });
    await clicar(quadro(), "Desmarcar Reencontro");
    expect(dialogo()!.textContent).toContain("Paula Teste continua líder da célula atual.");
  });

  it("enquanto salva, o diálogo não fecha nem manda de novo", async () => {
    await abrirFicha();
    let soltar!: (contato: Contact) => void;
    m.salvar.mockImplementation(() => new Promise<Contact>((resolve) => { soltar = resolve; }));
    await clicar(quadro(), "Marcar Reencontro");
    await clicar(dialogo(), "Marcar");

    expect(botao(dialogo(), "Salvando…")!.disabled).toBe(true);
    expect(botao(dialogo(), "Cancelar")!.disabled).toBe(true);
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(dialogo()).not.toBeNull();
    expect(m.salvar).toHaveBeenCalledTimes(1);

    await act(async () => soltar({ ...gravado, aptoLider: true }));
    await esperar();
    expect(dialogo()).toBeNull();
  });
});

describe("quem não pode", () => {
  it("pastor não vê o controle, só a avaliação", async () => {
    m.roles = ["pastor"];
    await abrirFicha();
    expect(quadro()).toBeNull();
    expect(container.querySelector('section[aria-label="Avaliação de aptidão à liderança"]')).not.toBeNull();
  });

  it.each([
    ["arquivada", { arquivada: true }, "Pessoa arquivada. Reative a pessoa para mudar esta marca."],
    ["fora da igreja", { semInteresse: true }, "Pessoa fora da igreja não pode receber esta marca."],
  ])("pessoa %s: diz o motivo no lugar do botão", async (_nome, pessoa, motivo) => {
    await abrirFicha(pessoa);
    expect(quadro()!.textContent).toContain(motivo);
    expect(quadro()!.querySelector("button")).toBeNull();
  });

  it("fora da igreja com a marca antiga: ainda dá para desmarcar", async () => {
    await abrirFicha({ semInteresse: true, aptoLider: true });
    expect(botao(quadro(), "Desmarcar Reencontro")).toBeDefined();
  });

  it.each([
    [422, "Pessoa fora da igreja não pode ser apta a liderar"],
    [403, "Você não tem permissão para acessar este recurso"],
    [404, "Contato não encontrado"],
    [0, "Sem conexão com o servidor."],
  ])("recusa %s: mostra o motivo no diálogo, nada muda e dá para tentar de novo", async (status, motivo) => {
    await abrirFicha();
    m.salvar.mockRejectedValueOnce(new ApiError(status, motivo));
    await clicar(quadro(), "Marcar Reencontro");
    await clicar(dialogo(), "Marcar");
    expect(dialogo()!.querySelector('[role="alert"]')?.textContent).toBe(motivo);
    expect(quadro()!.textContent).toContain("Não marcado");
    expect(container.querySelector(".toast")).toBeNull();

    await clicar(dialogo(), "Marcar");
    expect(dialogo()).toBeNull();
    expect(quadro()!.textContent).toContain("Desmarcar Reencontro");
  });

  it("fechar depois de uma recusa apaga o erro antigo", async () => {
    await abrirFicha();
    m.salvar.mockRejectedValueOnce(new ApiError(422, "Recusa sintética"));
    await clicar(quadro(), "Marcar Reencontro");
    await clicar(dialogo(), "Marcar");
    await clicar(dialogo(), "Cancelar");
    await clicar(quadro(), "Marcar Reencontro");
    expect(dialogo()!.querySelector('[role="alert"]')).toBeNull();
  });

  it("sessão vencida: segue o caminho da tela, sem mostrar erro", async () => {
    await abrirFicha();
    m.salvar.mockRejectedValueOnce(new SessionExpiredError());
    await clicar(quadro(), "Marcar Reencontro");
    await clicar(dialogo(), "Marcar");
    expect(m.expire).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
