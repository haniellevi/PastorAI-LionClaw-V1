// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ContatosScreen } from "./ContatosScreen";

const auth = vi.hoisted(() => ({
  token: "sessao-laboratorio", id: "conta-a", church: "igreja-a", roles: ["admin"], expire: vi.fn(),
}));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    token: auth.token,
    user: { roles: auth.roles, appUserId: auth.id, churchId: auth.church },
    expireSession: auth.expire,
  }),
}));
vi.mock("@/lib/permissions-context", () => ({ usePermissions: () => ({ matrix: { pastor: [] } }) }));
vi.mock("../enviar/AvaliacaoPanel", () => ({ AvaliacaoPanel: () => null }));
vi.mock("./ReencontroPanel", () => ({ ReencontroPanel: () => null }));

const person = {
  id: "pessoa-a", nome: "Pessoa Laboratório A", telefone: "5500" + "0".repeat(9), email: null,
  tipo: "visitante", etapa: "ganhar", celulaId: null, presencasCelula: 0, arquivada: false,
};
const other = { ...person, id: "pessoa-b", nome: "Pessoa Laboratório B" };
const cell = { id: "celula-a", nome: "Célula Laboratório A", ativo: true, liderId: "lider-a" };
const current = { ...cell, id: "celula-b", nome: "Célula Laboratório B" };
const linked = { ...person, celulaId: current.id, celulaNome: current.nome };
const recentCell = { ...cell, id: "celula-recente", nome: "Célula Laboratório Recente" };
let contacts: Array<Omit<typeof person, "celulaId"> & { celulaId: string | null }>;
const conflict = () => Response.json({ detail: { error: "cell_link_changed", message: "mensagem variável" } }, { status: 409 });
const list = <T,>(items: T[]) => ({ items, page: 1, pageSize: 50, total: items.length });

let host: HTMLDivElement;
let root: Root;
let post: () => Response | Promise<Response>;
let detail: () => Response | Promise<Response>;
let paths: { method: string; path: string; body?: unknown }[];
const reads = () => paths.filter(({ method, path }) => method === "GET" && path === "/contacts/pessoa-a");
const writes = () => paths.filter(({ method }) => method === "POST");

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => {
  auth.token = "sessao-laboratorio";
  auth.id = "conta-a";
  auth.church = "igreja-a";
  auth.roles = ["admin"];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  paths = [];
  contacts = [person, other];
  post = conflict;
  detail = () => Response.json(linked);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? "GET";
    paths.push({ method, path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (path === "/contacts/pessoa-a/cell" && method === "POST") return post();
    if (path === "/contacts/pessoa-a") return detail();
    if (path === "/contacts") return Response.json({ ...list(contacts), searchSupported: true });
    if (path === "/cells" || path === "/cells/lookup") return Response.json(list([cell, recentCell]));
    return Response.json(list([]));
  }));
  Object.defineProperty(HTMLElement.prototype, "offsetParent", { configurable: true, get() { return this.parentElement; } });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function findButton(name: string) {
  return [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === name);
}
async function click(name: string) {
  const button = findButton(name);
  if (!button) throw new Error(`Botão ausente no laboratório: ${name}`);
  await act(async () => button.click());
}
async function open(id = person.id) {
  await act(async () => root.render(<ContatosScreen selectedId={id} />));
}
async function requestLink() {
  await click("Vincular célula");
  const row = [...host.querySelectorAll("button")].find(button => button.textContent?.startsWith(cell.nome));
  if (!row) throw new Error("Célula ausente no laboratório");
  await act(async () => row.click());
  await click("Confirmar vínculo");
}

it("409 de vínculo alterado troca a edição por leitura e nunca repete a escrita", async () => {
  await open();
  await requestLink();
  expect(host.textContent).toContain("O vínculo desta pessoa mudou.");
  expect(host.textContent).not.toContain("mensagem variável");
  expect(findButton("Confirmar vínculo")).toBeUndefined();
  expect(reads()).toHaveLength(0);
  await click("Conferir vínculo atual");
  expect(host.textContent).toContain("Vínculo atual: Célula Laboratório B");
  expect(host.textContent).not.toContain("conectado à célula.");
  expect(reads()).toHaveLength(1);
  expect(writes()).toEqual([{ method: "POST", path: "/contacts/pessoa-a/cell", body: { celulaId: cell.id } }]);
});

it("se a leitura falha, mantém o conflito e retenta apenas o GET", async () => {
  detail = () => Response.json({}, { status: 503 });
  await open();
  await requestLink();
  await click("Conferir vínculo atual");
  expect(host.textContent).toContain("Não foi possível conferir o vínculo atual.");
  expect(findButton("Confirmar vínculo")).toBeUndefined();
  detail = () => Response.json(linked);
  await click("Conferir vínculo atual");
  expect(reads()).toHaveLength(2);
  expect(writes()).toHaveLength(1);
});

it.each([
  ["403 separado", () => Response.json({ detail: "detail interno" }, { status: 403 }), "Você não tem permissão"],
  ["rede separada", () => Promise.reject(new TypeError("rede fictícia")), "Falha de conexão"],
  ["member_already_active distinto", () => Response.json({ detail: { error: "member_already_active", message: "Pessoa já está em uma célula ativa" } }, { status: 409 }), "Pessoa já está em uma célula ativa"],
  ["outro 409", () => Response.json({ detail: "Célula indisponível" }, { status: 409 }), "Célula indisponível"],
] as const)("mantém a falha de %s no seletor", async (_name, reply, message) => {
  post = reply;
  await open();
  await requestLink();
  expect(host.textContent).toContain(message);
  expect(host.textContent).not.toContain("O vínculo desta pessoa mudou.");
  expect(findButton("Confirmar vínculo")).toBeDefined();
  expect(writes()).toHaveLength(1);
});

it("um vínculo legítimo ainda confirma e não consulta antes do POST", async () => {
  post = () => Response.json({ ...person, celulaId: cell.id });
  await open();
  await requestLink();
  expect(host.textContent).toContain("conectado à célula.");
  expect(reads()).toHaveLength(0);
  expect(writes()).toHaveLength(1);
});

it("a leitura atrasada da primeira ficha não aparece na segunda ou na sessão seguinte", async () => {
  let resolveRead!: (value: Response) => void;
  detail = () => new Promise(resolve => { resolveRead = resolve; });
  await open();
  await requestLink();
  await click("Conferir vínculo atual");
  auth.token = "sessao-laboratorio-b";
  auth.id = "conta-b";
  auth.church = "igreja-b";
  await open(other.id);
  await act(async () => resolveRead(Response.json(linked)));
  expect(host.querySelector("#people-detail")?.textContent).toContain(other.nome);
  expect(host.textContent).not.toContain("Vínculo atual: Célula Laboratório B");
  expect(findButton("Confirmar vínculo")).toBeUndefined();
  expect(writes()).toHaveLength(1);
});

it("a orientação para transferir exige acesso à Central", async () => {
  auth.roles = ["pastor"];
  await open();
  await requestLink();
  expect(host.textContent).toContain("O vínculo desta pessoa mudou.");
  expect(host.textContent).not.toContain("Transferir em Gerenciar células");
});

function closeLinkDialog() {
  const close = host.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Fechar"]');
  if (!close) throw new Error("Controle de fechar ausente no laboratório");
  return act(async () => close.click());
}

it("mantém a célula conferida em Pessoas ao fechar a janela sem outro GET ou POST", async () => {
  await open();
  await requestLink();
  expect(host.querySelector("#people-detail")?.textContent).toContain(person.nome);
  await click("Conferir vínculo atual");
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Vínculo atual: Célula Laboratório B");

  const beforeClosing = paths.length;
  await closeLinkDialog();
  const card = host.querySelector("#people-detail");
  expect(card?.textContent).toContain(current.nome);
  expect(card?.textContent).not.toContain("Nenhuma célula vinculada");
  expect(card?.textContent).not.toContain("Vincular célula");
  expect(card?.textContent).toContain(person.nome);
  expect(paths).toHaveLength(beforeClosing);
  expect(reads()).toHaveLength(1);
  expect(writes()).toHaveLength(1);
});

it("se o GET devolve outra ficha, Pessoas orienta a conferir e mantém o POST indisponível", async () => {
  detail = () => Response.json({ ...other, celulaId: current.id, celulaNome: current.nome });
  await open();
  await requestLink();
  await click("Conferir vínculo atual");
  expect(host.textContent).toContain("Não foi possível conferir o vínculo atual.");
  await closeLinkDialog();
  const card = host.querySelector("#people-detail");
  expect(card?.textContent).not.toContain(current.nome);
  expect(card?.textContent).not.toContain("Nenhuma célula vinculada");
  expect(card?.textContent).toContain("Rever vínculo da célula");
  await click("Rever vínculo da célula");
  expect(findButton("Confirmar vínculo")).toBeUndefined();
  expect(reads()).toHaveLength(1);
  expect(writes()).toHaveLength(1);
});

it.each([["pessoa", false], ["conta", true]] as const)(
  "ignora a célula conferida quando muda de %s antes do GET",
  async (_case, switchAccount) => {
    let respond!: (response: Response) => void;
    detail = () => new Promise(resolve => { respond = resolve; });
    await open();
    await requestLink();
    await click("Conferir vínculo atual");
    if (switchAccount) {
      auth.token = "outro-token-ficticio";
      auth.id = "outra-conta-ficticia";
      auth.church = "outra-igreja-ficticia";
    }
    await open(switchAccount ? person.id : other.id);
    await act(async () => respond(Response.json({ ...linked, celulaNome: current.nome })));
    const card = host.querySelector("#people-detail");
    expect(card?.querySelector("h3")?.textContent).toBe(switchAccount ? person.nome : other.nome);
    expect(card?.textContent).not.toContain(current.nome);
    expect(card?.textContent).toContain("Nenhuma célula vinculada");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(writes()).toHaveLength(1);
  },
);

it("a conferência antiga não sobrescreve a célula de uma lista atualizada durante o GET", async () => {
  let respond!: (response: Response) => void;
  detail = () => new Promise(resolve => { respond = resolve; });
  await open();
  await requestLink();
  await click("Conferir vínculo atual");
  contacts = [{ ...person, celulaId: recentCell.id }, other];
  const search = host.querySelector<HTMLInputElement>("#people-search");
  if (!search) throw new Error("Busca de Pessoas ausente no laboratório");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "Pessoa Laboratório");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 275)); });
  expect(host.querySelector("#people-detail")?.textContent).toContain(recentCell.nome);

  await act(async () => respond(Response.json({ ...linked, celulaNome: current.nome })));
  await closeLinkDialog();
  const card = host.querySelector("#people-detail");
  expect(card?.textContent).toContain(recentCell.nome);
  expect(card?.textContent).not.toContain(current.nome);
  expect(writes()).toHaveLength(1);
});
