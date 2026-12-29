// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContatosScreen } from "./ContatosScreen";
import { GanharScreen } from "./GanharScreen";
import { DashboardScreen } from "@/components/dashboard/DashboardScreen";
import { linkContactCell } from "@/lib/contacts-api";
import { UncertainCellLinkError } from "@/lib/dashboard-api";

const auth = vi.hoisted(() => ({
  token: "sessao-a", accountId: "conta-a", churchId: "igreja-a", expire: vi.fn(),
}));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    token: auth.token,
    user: { roles: ["admin"], appUserId: auth.accountId, churchId: auth.churchId, nome: "Pessoa de teste" },
    expireSession: auth.expire,
  }),
}));
vi.mock("@/lib/permissions-context", () => ({ usePermissions: () => ({ matrix: undefined }) }));
vi.mock("../enviar/AvaliacaoPanel", () => ({ AvaliacaoPanel: () => null }));
vi.mock("./ReencontroPanel", () => ({ ReencontroPanel: () => null }));
vi.mock("@/lib/use-hash-route", () => ({ useHashRoute: () => ["dashboard", vi.fn()] }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const screens = ["Pessoas", "Ganhar", "Hoje"] as const;
type Screen = typeof screens[number];
const sessionA = { token: "sessao-a", accountId: "conta-a", churchId: "igreja-a" };
const sessionB = { token: "sessao-b", accountId: "conta-b", churchId: "igreja-b" };
const person = {
  id: "ficha-alfa", nome: "Alfa Fictícia", telefone: "5500" + "0".repeat(9), tipo: "contato",
  etapa: "ganhar", subetapa: "novo_contato", celulaId: null, presencasCelula: 0, arquivada: false,
};
const cell = { id: "celula-alfa", nome: "Célula Fictícia Alfa", ativo: true, liderId: "lider-ficticio" };
const detail = "/contacts/ficha-alfa";
const write = detail + "/cell";
const paged = <T,>(items: T[]) => ({ items, page: 1, pageSize: 50, total: items.length });
const conflict = () => Response.json({ detail: { error: "cell_link_changed", message: "Conflito fictício." } }, { status: 409 });
const forbidden = () => Response.json({ detail: "Recusa fictícia." }, { status: 403 });
const success = () => Response.json({ ...person, celulaId: cell.id, nome: "Resultado anterior" });
const queue = [person, { id: "ficha-beta", nome: "Beta Fictícia" }].map(p => ({
  id: `fila-${p.id}`, titulo: p.nome, tipo: "conectar_celula", pessoaId: p.id,
  responsavelId: null, status: "pendente", prioridade: 1, canMessage: false,
}));

let host: HTMLDivElement;
let root: Root;
let requests: Array<{ method: string; path: string; token: string | null; body: unknown }>;
let posts: Array<(response: Response) => void>;
let currentCellName: string;
let currentCellId: string;

beforeEach(() => {
  Object.assign(auth, sessionA);
  auth.expire.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  requests = [];
  posts = [];
  currentCellName = cell.nome;
  currentCellId = cell.id;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? "GET";
    requests.push({
      method, path, token: new Headers(init?.headers).get("Authorization"),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    if (method === "POST" && path === write) return new Promise<Response>(resolve => posts.push(resolve));
    if (path === detail) return Response.json({ ...person, celulaId: currentCellId, celulaNome: currentCellName });
    if (path === "/contacts" || path === "/pipeline") return Response.json(paged([person]));
    if (path === "/pipeline/summary" || path === "/work-queue/snapshot") return new Response(null, { status: 404 });
    if (path === "/work-queue") return Response.json(paged(queue));
    if (path === "/cells" || path === "/cells/lookup") return Response.json(paged([cell]));
    if (path === "/team/lookup") return Response.json(paged([]));
    return Response.json(paged([]));
  }));
  Object.defineProperty(HTMLElement.prototype, "offsetParent", { configurable: true, get() { return this.parentElement; } });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function render(screen: Screen) {
  await act(async () => root.render(screen === "Pessoas" ? <ContatosScreen selectedId={person.id} />
    : screen === "Ganhar" ? <GanharScreen /> : <DashboardScreen />));
}
function button(label: string, attr = false) {
  const found = [...host.querySelectorAll("button")].find(b =>
    (attr ? b.getAttribute("aria-label") : b.textContent?.trim()) === label,
  );
  if (!found) throw new Error(`Botão ausente no laboratório: ${label}`);
  return found;
}
const action = (screen: Screen) => screen === "Hoje" ? button(`Conectar à célula: ${person.nome}`, true) : button("Vincular célula");

async function start(screen: Screen) {
  const openButton = action(screen);
  expect(openButton.disabled).toBe(false);
  await act(async () => openButton.click());
  const choice = [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent?.startsWith(cell.nome));
  if (!choice) throw new Error("Célula ausente no laboratório");
  const before = posts.length;
  if (screen === "Hoje") {
    await act(async () => { choice.click(); choice.click(); });
  } else {
    await act(async () => choice.click());
    const confirm = button("Confirmar vínculo");
    await act(async () => { confirm.click(); confirm.click(); });
  }
  expect(posts).toHaveLength(before + 1);
}

function expectNoOldOutcome() {
  expect(host.textContent).not.toMatch(/Resultado anterior|Conectado à célula|conectado à célula|O vínculo desta pessoa mudou|Você não tem permissão/);
  expect(auth.expire).not.toHaveBeenCalled();
}
function expectAllAvailable(screen: Screen) {
  expect(action(screen).disabled).toBe(false);
  if (screen === "Hoje") expect(button("Conectar à célula: Beta Fictícia", true).disabled).toBe(false);
}

describe.each(screens)("%s e a posse do envio de vínculo", screen => {
  it.each([
    ["sessão", { token: sessionB.token }, success],
    ["conta", { accountId: sessionB.accountId }, forbidden],
    ["igreja", { churchId: sessionB.churchId }, conflict],
  ] as const)("libera a ação após troca de %s, sem esperar ou aplicar o POST antigo", async (_scope, change, reply) => {
    await render(screen);
    await start(screen);
    Object.assign(auth, change);
    await render(screen);
    const releasedBeforeReply = !action(screen).disabled;
    expect(host.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => posts[0]?.(reply()));
    expectAllAvailable(screen);
    expect(releasedBeforeReply).toBe(true);
    expectNoOldOutcome();
    expect(posts).toHaveLength(1);
  });

  it("descarta A e B antigos sem liberar o novo POST ao voltar a A", async () => {
    await render(screen);
    await start(screen);
    Object.assign(auth, sessionB);
    await render(screen);
    await start(screen);
    Object.assign(auth, sessionA);
    await render(screen);
    await start(screen);

    await act(async () => posts[0]?.(success()));
    await act(async () => posts[1]?.(forbidden()));
    expectNoOldOutcome();
    if (screen === "Hoje") {
      expect(button("Conectar à célula: Beta Fictícia", true).disabled).toBe(true);
    } else {
      expect(button("Confirmar vínculo").disabled).toBe(true);
    }
    expect(posts).toHaveLength(3);

    await act(async () => posts[2]?.(conflict()));
    expect(host.textContent).toContain("O vínculo desta pessoa mudou.");
    const beforeRead = requests.filter(r => r.method === "GET" && r.path === detail).length;
    await act(async () => button("Conferir vínculo atual").click());
    expect(host.textContent).toContain("Vínculo atual: Célula Fictícia Alfa");
    expect(requests.filter(r => r.method === "GET" && r.path === detail)).toHaveLength(beforeRead + 1);
    expect(requests.filter(r => r.method === "POST")).toEqual([sessionA, sessionB, sessionA].map(s => ({
      method: "POST", path: write, token: `Bearer ${s.token}`, body: { celulaId: cell.id },
    })));
  });
});

describe.each(screens)("%s e a identidade do retorno do primeiro vínculo", screen => {
  it.each([
    ["outra ficha", { ...person, id: "ficha-beta", nome: "Ficha trocada", celulaId: cell.id }],
    ["sem id", { nome: "Ficha sem identificação", celulaId: cell.id }],
    ["nulo", null],
  ] as const)("mantém a escrita incerta quando o 200 retorna corpo %s", async (_label, payload) => {
    await render(screen);
    const before = [...host.querySelectorAll("tbody tr")].map(row => row.textContent);
    const reads = () => requests.filter(r => r.method === "GET" && r.path === detail);
    const initialReads = reads().length;
    await start(screen);
    await act(async () => posts[0]?.(Response.json(payload)));

    expect(host.textContent).not.toMatch(/Conectado à célula|conectado à célula|O vínculo desta pessoa mudou|Ficha trocada|Ficha sem identificação/);
    expect(host.textContent).toContain("Não foi possível confirmar o resultado do vínculo.");
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    if (screen === "Pessoas") expect(button("Rever vínculo da célula").disabled).toBe(false);
    else expect(action(screen).disabled).toBe(false);
    expect([...host.querySelectorAll("tbody tr")].map(row => row.textContent)).toEqual(before);
    if (screen === "Hoje") {
      expect(host.querySelector('[data-q="fila-ficha-alfa"]')?.getAttribute("data-state")).toBe("pending");
      expect(button("Conectar à célula: Beta Fictícia", true).disabled).toBe(false);
    }
    expect(reads()).toHaveLength(initialReads);

    await act(async () => button("Conferir vínculo atual").click());
    expect(host.textContent).toContain("Vínculo atual: Célula Fictícia Alfa");
    if (screen === "Pessoas") {
      const card = host.querySelector("#people-detail");
      expect(card?.textContent).toContain(cell.nome);
      expect(card?.textContent).not.toContain("Vincular célula");
    } else {
      expect(action(screen).disabled).toBe(false);
    }
    expect(reads()).toHaveLength(initialReads + 1);
    expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
  });

  it("200 da própria ficha conclui com um POST", async () => {
    await render(screen);
    await start(screen);
    await act(async () => posts[0]?.(Response.json({ ...person, celulaId: cell.id })));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.textContent).toMatch(/conectado à célula/i);
    expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
    if (screen === "Hoje") {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)); });
      expect(host.textContent).not.toContain(person.nome);
      expect(button("Conectar à célula: Beta Fictícia", true).disabled).toBe(false);
    }
  });
});

describe("destino do retorno do primeiro vínculo", () => {
  it.each([
    ["trocado", "celula-beta"],
    ["ausente", undefined],
    ["nulo", null],
  ] as const)("Hoje mantém a pendência com destino %s e permite só conferir", async (_case, celulaId) => {
    currentCellName = "Célula Atual Diferente";
    currentCellId = "celula-beta";
    await render("Hoje");
    await start("Hoje");
    await act(async () => posts[0]?.(Response.json({ ...person, celulaId })));

    expect(host.textContent).toContain("Não foi possível confirmar o resultado do vínculo.");
    expect(host.textContent).not.toMatch(/Conectado à célula|O vínculo desta pessoa mudou/);
    expect(host.querySelector('[data-q="fila-ficha-alfa"]')?.getAttribute("data-state")).toBe("pending");
    expect(host.querySelector('[data-q="fila-ficha-beta"]')?.getAttribute("data-state")).toBe("pending");
    expect(requests.filter(r => r.method === "GET" && r.path === detail)).toHaveLength(0);

    await act(async () => button("Conferir vínculo atual").click());
    expect(host.textContent).toContain("Vínculo atual: Célula Atual Diferente");
    expect(host.querySelector('[data-q="fila-ficha-alfa"]')?.getAttribute("data-state")).toBe("pending");
    expect(requests.filter(r => r.method === "GET" && r.path === detail)).toHaveLength(1);
    expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
  });

  it.each([
    ["trocado", "celula-beta"],
    ["ausente", undefined],
    ["nulo", null],
  ] as const)("o cliente de Pessoas e Ganhar recusa corpo com destino %s", async (_case, celulaId) => {
    const received = linkContactCell(auth.token, person.id, cell.id);
    const rejected = expect(received).rejects.toBeInstanceOf(UncertainCellLinkError);
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    posts[0]?.(Response.json({ ...person, celulaId }));
    await rejected;
    expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
  });

  it("Hoje aceita a confirmação do mesmo destino quando a fila está atrasada", async () => {
    await render("Hoje");
    await start("Hoje");
    await act(async () => posts[0]?.(Response.json({ ...person, celulaId: cell.id })));
    expect(host.textContent).toContain("Conectado à célula.");
    expect(host.querySelector('[data-q="fila-ficha-alfa"]')?.getAttribute("data-state")).toBe("resolving");
    expect(host.querySelector('[data-q="fila-ficha-beta"]')?.getAttribute("data-state")).toBe("pending");
    expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
  });

  it("o cliente aceita dois pedidos explícitos ao mesmo destino com os IDs corretos", async () => {
    const updated = { ...person, nome: "Nome atualizado", celulaId: cell.id };
    for (const index of [0, 1]) {
      const received = linkContactCell(auth.token, person.id, cell.id);
      await vi.waitFor(() => expect(posts).toHaveLength(index + 1));
      posts[index]?.(Response.json(updated));
      await expect(received).resolves.toEqual(updated);
    }
    expect(requests.map(r => ({ method: r.method, path: r.path, body: r.body }))).toEqual([
      { method: "POST", path: write, body: { celulaId: cell.id } },
      { method: "POST", path: write, body: { celulaId: cell.id } },
    ]);
  });
});
