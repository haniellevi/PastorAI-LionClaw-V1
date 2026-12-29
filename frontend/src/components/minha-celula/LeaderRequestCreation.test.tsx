// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MultiplicationRequestModal } from "./MultiplicationRequestModal";
import { SensitiveFieldRequestModal } from "./SensitiveFieldRequestModal";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const INACTIVE = "A célula de origem está inativa";
const members = [{ pessoa_id: "m1", nome: "Pessoa Exemplo", papel: "membro", ativo: true }];
const onToast = vi.fn();
const onCreated = vi.fn();
const onClose = vi.fn();
const response = (status: number, body: unknown) => Response.json(body, { status });

let container: HTMLDivElement;
let root: Root;
let create = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  create = vi.fn();
  vi.stubGlobal("fetch", vi.fn((_url, init?: RequestInit) =>
    init?.method === "POST" ? create(init) : Promise.resolve(response(200, { items: [] })),
  ));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function open(type: "day" | "multiplication", token = "local-test") {
  const props = { token, cellId: "cell-example", members, onToast, onCreated, onClose };
  return act(async () => root.render(type === "day"
    ? <SensitiveFieldRequestModal tipo="alterar_dia" {...props} />
    : <MultiplicationRequestModal {...props} />));
}

async function change(field: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}

const submit = () => act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
const alert = () => container.querySelector('[role="alert"]')?.textContent;

describe.each(["day", "multiplication"] as const)("criação %s", (type) => {
  async function fill() {
    const select = container.querySelector("select")!;
    if (type === "day") {
      await change(select, "Terça-feira");
      await change(container.querySelector("textarea")!, "Proposta de exemplo.");
    } else {
      await change(container.querySelector("input")!, "Célula Filha Exemplo");
      await change(select, "m1");
    }
  }

  it("conflito é anunciado no diálogo e conserva a proposta para um novo envio explícito", async () => {
    create.mockResolvedValueOnce(response(409, { detail: INACTIVE }))
      .mockResolvedValueOnce(response(201, { id: "request-example" }));
    await open(type);
    await fill();
    await submit();
    expect(alert()).toBe(INACTIVE);
    expect(onToast).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    const original = create.mock.calls[0]![0].body;
    expect(create).toHaveBeenCalledTimes(1);

    await submit();
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]![0].body).toBe(original);
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "ok" }));
  });

  it.each([
    [401, "Não foi possível enviar a solicitação."],
    [403, "Acesso recusado."],
    [500, "Erro de exemplo."],
  ])("preserva aviso e ausência de sucesso para HTTP %i", async (status, message) => {
    create.mockResolvedValueOnce(response(status, { detail: message }));
    await open(type);
    await fill();
    await submit();
    expect(alert()).toBe(message);
    expect(onToast).toHaveBeenCalledExactlyOnceWith({ kind: "err", text: message });
    expect(onClose).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it.each([201, 401, 403, 409] as const)("ignora resposta tardia %i após troca de sessão", async (status) => {
    let finish!: (result: Response) => void;
    create.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    await open(type);
    await fill();
    await submit();
    await open(type, "another-test-session");
    await act(async () => finish(response(status, { id: "old-request", detail: INACTIVE })));
    expect(alert()).toBeUndefined();
    expect(onToast).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });
});
