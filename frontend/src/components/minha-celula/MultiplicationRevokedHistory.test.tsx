// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EnviarScreen } from "@/components/enviar/EnviarScreen";
import { MinhaCelulaLider } from "./MinhaCelulaLider";

const fixture = vi.hoisted(() => ({
  user: { appUserId: "conta-teste", churchId: "igreja-teste", roles: ["lider_celula"] },
  token: "sessao-ficticia-a",
  expireSession: vi.fn(),
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => fixture }));
vi.mock("@/lib/hidden-features", () => ({ isHidden: () => true }));
vi.mock("@/components/enviar/PedidosLideranca", () => ({ PedidosLideranca: () => null }));
vi.mock("@/lib/multiplicacoes-api", () => ({ getMultiplicacoesList: async () => ({ pendentes: [], registradas: [] }) }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const person = { pessoa_id: "pessoa-exemplo", nome: "Pessoa Fictícia", papel: "membro", ativo: true };
const row = (id: string, name: string) => ({
  id, celula_id: "origem-pedido", tipo: "multiplicacao", status: "ajuste_solicitado",
  solicitante_id: "pessoa-exemplo", observacao_central: `Observação de ${name}`,
  payload_proposto: { nome_nova_celula: name, novo_lider_id: person.pessoa_id, membros_transferidos_ids: [person.pessoa_id] },
});
const requested = (rowId: string, name: string) => ({ items: [row(rowId, name)], total: 1 });
const denied = "Histórico indisponível por acesso recusado.";
const empty = { items: [], total: 0 };
const historyFetch = vi.fn();
const membersFetch = vi.fn();
const putFetch = vi.fn();
const unexpectedWrites = vi.fn();
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fixture.token = "sessao-ficticia-a";
  fixture.expireSession.mockClear();
  historyFetch.mockReset().mockImplementation(() => Promise.resolve(Response.json(requested("pedido-a", "Proposta anterior"))));
  membersFetch.mockReset().mockImplementation(() => Promise.resolve(Response.json({ members: [person] })));
  putFetch.mockReset();
  unexpectedWrites.mockClear();
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (init?.method === "PUT" && path.endsWith("/resubmit")) return putFetch(path);
    if (init?.method && init.method !== "GET") {
      unexpectedWrites(init.method, path);
      throw new Error("Escrita fora da sonda");
    }
    if (path === "/cell-requests") return historyFetch();
    if (path === "/cells/origem-pedido/members") return membersFetch();
    if (path === "/cells/me/leading") return Promise.resolve(Response.json([{ id: "celula-exemplo", nome: "Célula Fictícia" }]));
    if (path.endsWith("/members")) return Promise.resolve(Response.json({ members: [] }));
    if (path.endsWith("/reunioes")) return Promise.resolve(Response.json([]));
    return Promise.resolve(Response.json(empty));
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  expect(unexpectedWrites).not.toHaveBeenCalled();
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const history = () => host.querySelector('[aria-label="Minhas solicitações"]')!;
const dialog = () => host.querySelector('[role="dialog"]');
const button = (text: string, node: ParentNode = host) =>
  [...node.querySelectorAll("button")].find((item) => item.textContent?.trim() === text);

async function click(text: string, node?: ParentNode) {
  const target = button(text, node)!;
  expect(target).toBeDefined();
  expect(target.disabled).toBe(false);
  await act(async () => target.click());
}

function defer(api: ReturnType<typeof vi.fn>) {
  let resolve!: (res: Response) => void;
  api.mockReturnValueOnce(new Promise<Response>((complete) => { resolve = complete; }));
  return (body: unknown, status = 200) => act(async () => resolve(Response.json(body, { status })));
}

describe.each([
  { name: "Minha Célula", Screen: MinhaCelulaLider },
  { name: "Enviar", Screen: EnviarScreen },
])("$name", ({ name, Screen }) => {
  const render = () => act(async () => root.render(<Screen />));
  async function open() {
    await render();
    if (name === "Minha Célula") await click("Solicitações");
  }
  async function reload() {
    if (name === "Minha Célula") {
      fixture.token += "-renovado";
      await render();
    } else await click("Atualizar");
  }
  async function revoke() {
    historyFetch.mockResolvedValueOnce(Response.json({ detail: denied }, { status: 403 }));
    await reload();
    expect(history().textContent).toContain(denied);
    expect(button("Reenviar", history())).toBeUndefined();
    expect(dialog()).toBeNull();
  }
  async function recover() {
    historyFetch.mockResolvedValueOnce(Response.json(requested("pedido-b", "Proposta autorizada")));
    await click("Tentar novamente", history());
    expect(dialog()).toBeNull();
    expect(button("Reenviar", history())).toBeDefined();
  }

  it.each([200, 500])("a busca anterior de membros com HTTP %i perde efeito após 403", async (status) => {
    const previous = defer(membersFetch);
    await open();
    await click("Reenviar", history());
    await revoke();
    await previous({ members: [person], detail: "Falha antiga de membros" }, status);
    expect(dialog()).toBeNull();
    expect(host.textContent).not.toContain("Proposta anterior");
    expect(host.textContent).not.toContain("Não foi possível abrir a solicitação.");
    expect(host.textContent).not.toContain("Falha antiga de membros");
    expect(putFetch).not.toHaveBeenCalled();

    await recover();
    await click("Reenviar", history());
    expect(dialog()!.textContent).toContain("Observação de Proposta autorizada");
    expect(putFetch).not.toHaveBeenCalled();
  });

  it("uma leitura anterior não substitui nem libera a nova abertura autorizada", async () => {
    const previous = defer(membersFetch);
    const current = defer(membersFetch);
    await open();
    await click("Reenviar", history());
    await revoke();
    await recover();

    await click("Reenviar", history());
    expect(button("Abrindo…", history())).toBeDefined();
    await previous({ members: [person] });
    expect(dialog()).toBeNull();
    expect(button("Abrindo…", history())).toBeDefined();
    await current({ members: [person] });
    expect(dialog()!.textContent).toContain("Observação de Proposta autorizada");
    expect(putFetch).not.toHaveBeenCalled();
  });

  it("a recusa fecha um editor aberto e o PUT antigo não avisa, fecha ou recarrega o editor novo", async () => {
    const previous = defer(putFetch);
    await open();
    await click("Reenviar", history());
    await click("Reenviar solicitação", dialog()!);
    expect(putFetch).toHaveBeenCalledExactlyOnceWith("/cell-requests/pedido-a/resubmit");

    await revoke();
    await recover();
    await click("Reenviar", history());
    const editor = dialog();
    const reads = historyFetch.mock.calls.length;
    await previous({ id: "pedido-a" });
    expect(dialog()).toBe(editor);
    expect(dialog()!.textContent).toContain("Observação de Proposta autorizada");
    expect(host.textContent).not.toContain("Solicitação reenviada.");
    expect(historyFetch).toHaveBeenCalledTimes(reads);
    expect(putFetch).toHaveBeenCalledTimes(1);

    putFetch.mockResolvedValueOnce(Response.json({ id: "pedido-b" }));
    await click("Reenviar solicitação", dialog()!);
    expect(putFetch).toHaveBeenLastCalledWith("/cell-requests/pedido-b/resubmit");
    expect(putFetch).toHaveBeenCalledTimes(2);
    expect(dialog()).toBeNull();
  });

  it("uma falha temporária conserva o trabalho autorizado", async () => {
    const previous = defer(membersFetch);
    await open();
    await click("Reenviar", history());

    historyFetch.mockResolvedValueOnce(Response.json({ detail: "Falha temporária." }, { status: 500 }));
    await reload();
    expect(history().textContent).toContain("Falha temporária.");
    await previous({ members: [person] });
    expect(dialog()!.textContent).toContain("Observação de Proposta anterior");
    expect(putFetch).not.toHaveBeenCalled();
  });
});
