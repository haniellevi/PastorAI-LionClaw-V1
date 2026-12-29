// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MinhaCelulaLider } from "./MinhaCelulaLider";

const fixture = vi.hoisted(() => ({
  token: "sessao-a",
  user: { appUserId: "conta-a", churchId: "igreja-a", roles: ["lider_celula"] },
  cell: "celula-a",
  expireSession: () => {},
}));
const members = [{ pessoa_id: "m-exemplo", nome: "Pessoa Fictícia", papel: "membro", ativo: true }];

vi.mock("@/lib/auth-context", () => ({ useAuth: () => fixture }));
vi.mock("@/lib/cells-api", () => ({
  getMyLedCells: async () => [{ id: fixture.cell, nome: fixture.cell }],
  getCellMembers: async () => ({ members }),
  listReunioes: async () => [],
  fetchCellDetail: async () => ({ nome: fixture.cell }),
}));
vi.mock("@/lib/today-reports-api", () => ({ fetchPendingReportMeetingIds: async () => new Set() }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const inactive = "A célula de origem está inativa";
const draft = "Proposta fictícia";
const flows = [
  { label: "Alterar dia", field: "textarea", selection: "Terça-feira" },
  { label: "Solicitar multiplicação", field: "input[data-autofocus]", selection: "m-exemplo" },
] as const;
type Flow = (typeof flows)[number];
const reads = vi.fn();
const writes = vi.fn();
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fixture.token = "sessao-a";
  fixture.user = { ...fixture.user, appUserId: "conta-a", churchId: "igreja-a" };
  fixture.cell = "celula-a";
  reads.mockReset().mockImplementation(() => Promise.resolve(Response.json({ items: [] })));
  writes.mockReset();
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (init?.method && init.method !== "GET") {
      return writes(path, init.method, JSON.parse(String(init.body)), new Headers(init.headers).get("authorization"));
    }
    if (path === "/cell-requests") return reads(new Headers(init?.headers).get("authorization"));
    return Promise.resolve(Response.json({ items: [] }));
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = () => act(async () => root.render(<MinhaCelulaLider />));
const dialog = () => host.querySelector('[role="dialog"]');
const submit = () => dialog()!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const draftField = (flow: Flow) => dialog()!.querySelector<HTMLInputElement | HTMLTextAreaElement>(flow.field)!;

function pendingWrite() {
  let finish!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => { finish = resolve; });
  writes.mockReturnValueOnce(promise);
  return (status: number) => act(async () => finish(Response.json({ id: "pedido-ficticio", detail: inactive }, { status })));
}

async function click(label: string, within: ParentNode = host) {
  const button = [...within.querySelectorAll("button")].find((item) => item.textContent === label)!;
  await act(async () => button.click());
}

async function change(field: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}

async function open(flow: Flow, value = draft) {
  await click(flow.label);
  await change(draftField(flow), value);
  await change(dialog()!.querySelector("select")!, flow.selection);
}

async function start(flow: Flow) {
  await render();
  await click("Dados da célula");
  await open(flow);
  await click("Enviar solicitação", dialog()!);
}

async function context(dimension: "conta" | "célula", suffix: "a" | "b") {
  if (dimension === "conta") fixture.user = { ...fixture.user, appUserId: `conta-${suffix}` };
  else {
    fixture.cell = `celula-${suffix}`;
    // Refaz a leitura da liderança, sem inventar um seletor de célula.
    fixture.expireSession = () => {};
  }
  await render();
}

describe.each(flows)("$label", (flow) => {
  it.each(["conta", "célula"] as const)("voltar à %s anterior não reabre a criação, mesmo antes do POST terminar", async (dimension) => {
    const finish = pendingWrite();
    await start(flow);
    await context(dimension, "b");
    expect(dialog()).toBeNull();
    await context(dimension, "a");
    expect(dialog()).toBeNull();
    expect(writes).toHaveBeenCalledTimes(1);
    await finish(201);
    expect(dialog()).toBeNull();
    expect(host.textContent).not.toContain("enviada para aprovação");

    writes.mockResolvedValueOnce(Response.json({ id: "nova-proposta" }, { status: 201 }));
    await open(flow, "Nova proposta por gesto");
    await click("Enviar solicitação", dialog()!);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(dialog()).toBeNull();
  });

  it("refresco do token da mesma conta mantém o editor, a proposta e a decisão em voo", async () => {
    const finish = pendingWrite();
    await start(flow);
    const original = dialog();
    fixture.token = "sessao-a-renovada";
    await render();
    expect(dialog()).toBe(original);
    expect(draftField(flow).value).toBe(draft);
    expect(submit().disabled).toBe(true);
    await finish(409);
    expect(draftField(flow).value).toBe(draft);
    expect(submit().disabled).toBe(false);
    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(inactive);
    expect(writes).toHaveBeenCalledTimes(1);

    writes.mockResolvedValueOnce(Response.json({ id: "pedido-confirmado" }, { status: 201 }));
    await click("Enviar solicitação", dialog()!);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(writes.mock.calls[1]![3]).toBe("Bearer sessao-a-renovada");
  });

  it.each([201, 409])("POST %i de A não afeta o editor e o POST de B", async (status) => {
    const previous = pendingWrite();
    const current = pendingWrite();
    await start(flow);
    await context("conta", "b");
    await open(flow, "Proposta da outra conta");
    await click("Enviar solicitação", dialog()!);
    const editor = dialog();
    await previous(status);
    expect(dialog()).toBe(editor);
    expect(draftField(flow).value).toBe("Proposta da outra conta");
    expect(submit().disabled).toBe(true);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).not.toContain("enviada para aprovação");
    expect(writes).toHaveBeenCalledTimes(2);

    await current(409);
    expect([...host.querySelectorAll('[role="alert"]')].map((node) => node.textContent)).toEqual([inactive]);
    expect(draftField(flow).value).toBe("Proposta da outra conta");
    expect(submit().disabled).toBe(false);
    expect(writes).toHaveBeenCalledTimes(2);
  });
});

describe.each(flows)("reenvio de $label pelo pai", (flow) => {
  const returned = (id: string) => ({
    id, celula_id: fixture.cell, tipo: flow.label === "Alterar dia" ? "alterar_dia" : "multiplicacao",
    status: "ajuste_solicitado", motivo: "Motivo original.",
    observacao_central: "Reveja a proposta.",
    payload_proposto: flow.label === "Alterar dia"
      ? { dia_reuniao: "Segunda-feira" }
      : { nome_nova_celula: "Célula filha fictícia", novo_lider_id: "m-exemplo", membros_transferidos_ids: ["m-exemplo"] },
  });

  async function openList() {
    reads.mockImplementation((authorization) => Promise.resolve(Response.json({
      items: [returned(authorization === "Bearer sessao-b" ? "pedido-b" : "pedido-a")],
    })));
    await render();
    await click("Solicitações");
    await click("Reenviar");
    expect(dialog()!.textContent).toContain("Reveja a proposta.");
  }

  it.each([200, 409])("PUT %i anterior não fecha o editor novo, não avisa e não recarrega a lista", async (status) => {
    const previous = pendingWrite();
    await openList();
    await click("Reenviar solicitação", dialog()!);
    fixture.token = "sessao-b";
    await context("conta", "b");
    const afterSwitch = dialog();
    if (!afterSwitch) await click("Reenviar");
    const editor = dialog();
    const count = reads.mock.calls.length;
    await previous(status);
    expect(reads).toHaveBeenCalledTimes(count);
    expect(host.textContent).not.toContain("Solicitação reenviada.");
    expect(host.textContent).not.toContain(inactive);
    expect(afterSwitch).toBeNull();
    expect(dialog()).toBe(editor);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(writes.mock.calls[0]!.slice(0, 2)).toEqual(["/cell-requests/pedido-a/resubmit", "PUT"]);

    writes.mockResolvedValueOnce(Response.json({ id: "pedido-b" }));
    await click("Reenviar solicitação", editor!);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(writes.mock.calls[1]!.slice(0, 2)).toEqual(["/cell-requests/pedido-b/resubmit", "PUT"]);
    expect(dialog()).toBeNull();
    expect(reads).toHaveBeenCalledTimes(count + 1);
  });

  it("reenvio normal após refresco da sessão recarrega com o token atual, sem POST", async () => {
    const complete = pendingWrite();
    await openList();
    await click("Reenviar solicitação", dialog()!);
    const editor = dialog();
    fixture.token = "sessao-a-renovada";
    await render();
    expect(dialog()).toBe(editor);
    expect(submit().disabled).toBe(true);

    await complete(200);
    expect(dialog()).toBeNull();
    expect(reads).toHaveBeenLastCalledWith("Bearer sessao-a-renovada");
    expect(writes).toHaveBeenCalledTimes(1);
    expect(writes.mock.calls[0]!.slice(0, 2)).toEqual(["/cell-requests/pedido-a/resubmit", "PUT"]);
  });

  it("sair da célula e voltar não restaura pedido devolvido pendente", async () => {
    const previous = pendingWrite();
    await openList();
    await click("Reenviar solicitação", dialog()!);
    await context("célula", "b");
    expect(dialog()).toBeNull();
    await context("célula", "a");
    expect(dialog()).toBeNull();
    await previous(200);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain("Solicitação reenviada.");
  });
});
