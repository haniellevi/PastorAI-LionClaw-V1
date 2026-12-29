// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EnviarScreen } from "@/components/enviar/EnviarScreen";
import { MinhaCelulaLider } from "./MinhaCelulaLider";
import { MyRequestsList } from "./MyRequestsList";

const auth = vi.hoisted(() => ({
  user: null as { appUserId: string; churchId: string; roles: string[] } | null,
  token: null as string | null,
  expireSession: vi.fn(),
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => auth }));
vi.mock("@/lib/hidden-features", () => ({ isHidden: () => true }));
vi.mock("@/lib/cells-api", () => ({
  getMyLedCells: async () => [{ id: "celula-exemplo", nome: "Célula Fictícia" }],
  getCellMembers: async () => ({ members: [] }),
  listReunioes: async () => [],
  fetchCellDetail: async () => ({ nome: "Célula Fictícia" }),
}));
vi.mock("@/lib/today-reports-api", () => ({ fetchPendingReportMeetingIds: async () => new Set() }));
vi.mock("@/lib/multiplicacoes-api", () => ({
  getMultiplicacoesList: async () => ({ pendentes: [], registradas: [] }),
}));
vi.mock("@/components/enviar/PedidosLideranca", () => ({ PedidosLideranca: () => null }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const toast = vi.fn();
const account = { appUserId: "conta-a", churchId: "igreja-a", roles: ["lider_celula"] };
const empty = { items: [], total: 0 };
const item = (label: string) => ({ id: label, tipo: "alterar_dia", status: "ajuste_solicitado", celula_id: "celula-exemplo",
  solicitante_id: "pessoa-exemplo", payload_proposto: { dia_reuniao: "Quarta-feira" }, observacao_central: label });
const list = (label: string) => ({ items: [item(label)], total: 1 });

type Read = { token: string | null; resolve: (res: Response) => void };
let reads: Read[];
let team: Read[];
let writes: string[];
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  auth.token = "sessao-ficticia-a";
  auth.user = { ...account };
  reads = [];
  team = [];
  writes = [];
  auth.expireSession.mockReset();
  toast.mockReset();
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (init?.method && init.method !== "GET") {
      writes.push(init.method);
      throw new Error("Escrita fora da sonda");
    }
    const target = path === "/cell-requests" ? reads : path === "/team/lookup" ? team : null;
    if (target) return new Promise<Response>((resolve) => {
      target.push({ token: new Headers(init?.headers).get("authorization"), resolve });
    });
    return Promise.resolve(Response.json(empty));
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  expect(writes).toEqual([]);
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const history = () => host.querySelector('[aria-label="Minhas solicitações"]');
const show = (reloadToken = 0) => act(async () =>
  root.render(<MyRequestsList token={auth.token!} reloadToken={reloadToken} onToast={toast} />));
const answer = (read: Read, body: unknown, status = 200) =>
  act(async () => read.resolve(Response.json(body, { status })));
const labels = () => [...host.querySelectorAll(".req-obs")].map((node) => node.textContent);

async function click(label: string) {
  const button = [...host.querySelectorAll("button")].find((node) => node.textContent === label)!;
  await act(async () => button.click());
}

describe.each([
  { name: "Minha Célula", Screen: MinhaCelulaLider },
  { name: "Enviar", Screen: EnviarScreen },
])("$name com o consumidor real", ({ name, Screen }) => {
  const render = () => act(async () => root.render(<Screen />));
  async function open() {
    await render();
    if (name === "Minha Célula") await click("Solicitações");
  }

  it.each(["appUserId", "churchId"] as const)("esconde A na troca de %s e ignora o GET tardio", async (dimension) => {
    await open();
    await answer(reads[0]!, list("Histórico autorizado de A"));
    expect(labels()).toEqual(["Histórico autorizado de A"]);
    expect(history()!.textContent).toContain("Reenviar");

    // Mantém o token do fixture para exercer a lista montada. No app o token
    // autentica uma identidade, e Enviar remonta seu ramo ao trocar o token.
    auth.user = { ...account, [dimension]: "outro-contexto" };
    await render();
    expect(labels()).toEqual([]);
    expect(history()!.textContent).not.toContain("Reenviar");
    await answer(reads[1]!, list("Histórico autorizado de B"));
    expect(labels()).toEqual(["Histórico autorizado de B"]);
  });

  it.each([200, 500])("em A → B → A GET %i antigo não muda as linhas da sessão atual", async (status) => {
    await open();
    auth.user = { ...account, appUserId: "conta-b" };
    await render();
    auth.user = account;
    await render();

    await answer(reads[2]!, list("Histórico mais recente"));
    await answer(reads[1]!, list("Resposta fora de ordem de B"));
    await answer(reads[0]!, status === 200 ? list("Resposta antiga de A") : { detail: "Erro antigo de A" }, status);
    expect(labels()).toEqual(["Histórico mais recente"]);
    expect(history()!.querySelector('[role="alert"]')).toBeNull();
  });
});

it("descarta erro de recarga antiga e mantém o carregamento da mais recente", async () => {
  await show();
  await answer(reads[0]!, empty, 500);
  expect(history()!.querySelector('[role="alert"]')).not.toBeNull();
  await click("Tentar novamente");
  await show(1);
  expect(history()!.querySelector(".sk-line")).not.toBeNull();
  await answer(reads[1]!, { detail: "Falha obsoleta" }, 500);
  expect(history()!.textContent).not.toContain("Falha obsoleta");
  expect(history()!.querySelector(".sk-line")).not.toBeNull();
  await answer(reads[2]!, list("Recarga mais recente"));
  expect(labels()).toEqual(["Recarga mais recente"]);
});

it("preserva linhas da mesma identidade na renovação e usa somente o GET novo", async () => {
  await show();
  await answer(reads[0]!, list("Pedido próprio visível"));
  await show(1);
  auth.token = "sessao-ficticia-renovada";
  await show(1);
  expect(labels()).toEqual(["Pedido próprio visível"]);
  expect(reads[2]!.token).toBe("Bearer sessao-ficticia-renovada");
  await answer(reads[2]!, list("Pedido próprio atualizado"));
  await answer(reads[1]!, list("Pedido antigo da mesma conta"));
  expect(labels()).toEqual(["Pedido próprio atualizado"]);
});

it("reconsulta mudança de alcance e mantém histórico autorizado sem exigir que seja líder", async () => {
  auth.user = { ...account, roles: ["pastor"] };
  await show();
  await answer(reads[0]!, list("Lista com alcance pastoral"));
  await answer(team[0]!, { items: [{ usuarioId: account.appUserId, pessoaId: "pessoa-exemplo" }], total: 1 });
  expect(labels()).toEqual(["Lista com alcance pastoral"]);
  auth.user = { ...account, roles: ["membro"] };
  await show();
  expect(labels()).toEqual([]);
  expect(history()!.textContent).not.toContain("Reenviar");
  await answer(reads[1]!, list("Histórico próprio após a troca de função"));
  expect(labels()).toEqual(["Histórico próprio após a troca de função"]);
  expect(team).toHaveLength(1);
});

it.each(["token", "user"] as const)("sem %s não exibe nem consulta a lista e ignora resposta antiga", async (missing) => {
  await show();
  await answer(reads[0]!, list("Linhas antes de sair"));
  await show(1);
  auth[missing] = null;
  await show(1);
  expect(history()).toBeNull();
  expect(reads).toHaveLength(2);
  await answer(reads[1]!, list("Chegou depois de sair"));
  expect(history()).toBeNull();
});

it("403 atual oculta linhas e ações imediatamente, mesmo com lookup de autoria pendente", async () => {
  auth.user = { ...account, roles: ["pastor"] };
  await show();
  await answer(reads[0]!, list("Linhas antes da recusa"));
  await answer(team[0]!, { items: [{ usuarioId: account.appUserId, pessoaId: "pessoa-exemplo" }], total: 1 });
  expect(history()!.textContent).toContain("Cancelar");
  await show(1);
  await answer(reads[1]!, { detail: "Acesso recusado." }, 403);
  expect(labels()).toEqual([]);
  expect(history()!.textContent).not.toContain("Cancelar");
  expect(history()!.textContent).toContain("Acesso recusado.");
  await answer(team[1]!, empty);
  expect(labels()).toEqual([]);
});

it("401 obsoleto não encerra a sessão renovada, que é encerrada pelo próprio 401 atual", async () => {
  await show();
  auth.token = "sessao-ficticia-renovada";
  await show();
  await answer(reads[0]!, {}, 401);
  expect(auth.expireSession).not.toHaveBeenCalled();
  await answer(reads[1]!, {}, 401);
  expect(auth.expireSession).toHaveBeenCalledTimes(1);
  expect(labels()).toEqual([]);
});

it("o lookup de autoria antigo não altera as ações decididas pelo GET mais recente", async () => {
  auth.user = { ...account, roles: ["pastor"] };
  await show();
  await answer(reads[0]!, list("Par de leituras anterior"));
  await show(1);
  await answer(reads[1]!, list("Histórico e autoria atuais"));
  await answer(team[1]!, { items: [{ usuarioId: account.appUserId, pessoaId: "pessoa-exemplo" }], total: 1 });
  expect(history()!.textContent).toContain("Reenviar");
  await answer(team[0]!, { items: [{ usuarioId: account.appUserId, pessoaId: "outra-pessoa" }], total: 1 });
  expect(labels()).toEqual(["Histórico e autoria atuais"]);
  expect(history()!.textContent).toContain("Reenviar");
});
