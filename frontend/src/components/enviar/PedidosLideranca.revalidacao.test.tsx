// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PedidosLideranca } from "./PedidosLideranca";

vi.mock("../lookups/PaginatedLookup", () => ({
  PaginatedLookup: ({ onSelect }: { onSelect: (item: { id: string; nome: string }) => void }) =>
    <button type="button" onClick={() => onSelect({ id: "pessoa-ficticia", nome: "Candidata fictícia" })}>
      Escolher candidata
    </button>,
}));

const CAPACIDADE = "/enviar/pedidos-lideranca/capacidade";
const PEDIDOS = "/enviar/pedidos-lideranca";
let host: HTMLDivElement;
let root: Root;
let visible: boolean;
let onExpired: ReturnType<typeof vi.fn<() => void>>;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  root = createRoot(host);
  visible = true;
  onExpired = vi.fn<() => void>();
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible ? "visible" : "hidden");
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function montar(igreja = "igreja-a", revisaoCapacidade = 0) {
  return act(async () => root.render(
    <PedidosLideranca token="sessao-ficticia" contexto={igreja} abertura
      revisaoCapacidade={revisaoCapacidade} onExpired={onExpired} />,
  ));
}
function mudarVisibilidade(next: boolean) {
  return act(async () => {
    visible = next;
    document.dispatchEvent(new Event("visibilitychange"));
  });
}
async function pedir(nome: string) {
  const form = host.querySelector("form")!;
  expect(form).not.toBeNull();
  await act(async () => form.querySelector<HTMLButtonElement>('button[type="button"]')!.click());
  await act(async () => {
    form.querySelector<HTMLInputElement>('[name="nome"]')!.value = nome;
    form.querySelector<HTMLInputElement>('[name="bairro"]')!.value = "Bairro fictício";
    form.querySelector<HTMLInputElement>('[name="cobertura"]')!.value = "Equipe fictícia";
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

it("reutiliza o UUID após resposta perdida e só grava uma vez na mesma sessão", async () => {
  let aberto = true;
  let contexto = "igreja-a";
  let perderResposta!: () => void;
  const recebidos: { id: string; nome: string }[] = [];
  const gravacoes = new Set<string>();
  vi.stubGlobal("fetch", vi.fn((input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    if (path === CAPACIDADE) {
      expect(init.cache).toBe("no-store");
      return Promise.resolve(aberto
        ? Response.json({ solicitar: true, aprovar: false })
        : Response.json({ detail: "Pedidos de liderança indisponíveis no momento." }, { status: 404 }));
    }
    expect(path).toBe(PEDIDOS);
    expect(init.method).toBe("POST");
    const corpo = JSON.parse(String(init.body));
    recebidos.push(corpo);
    gravacoes.add(`${contexto}:${corpo.id}`);
    if (recebidos.length === 1) return new Promise<Response>((_, reject) => {
      perderResposta = () => reject(new TypeError("Transporte fictício interrompido"));
    });
    if (recebidos.length === 3) return Promise.reject(new TypeError("Outra resposta perdida"));
    return Promise.resolve(Response.json({ id: corpo.id }, { status: 201 }));
  }));

  await montar();
  await pedir("Célula fictícia");
  await mudarVisibilidade(false);
  expect(host.querySelector("form")).toBeNull();
  await act(async () => perderResposta());

  aberto = false;
  await mudarVisibilidade(true);
  expect(host.querySelector("form")).toBeNull();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(recebidos).toHaveLength(1);

  aberto = true;
  await montar("igreja-a", 1);
  expect(host.querySelector<HTMLInputElement>('[name="nome"]')?.value).toBe("");
  await pedir("Célula fictícia");
  expect(recebidos[0]!.id).toBe(recebidos[1]!.id);
  expect(gravacoes.size).toBe(1);

  await pedir("Outra célula fictícia");
  expect(recebidos[2]!.id).not.toBe(recebidos[1]!.id);
  expect(gravacoes.size).toBe(2);

  contexto = "igreja-b";
  await montar(contexto, 1);
  expect(host.querySelector<HTMLInputElement>('[name="nome"]')?.value).toBe("");
  await pedir("Outra célula fictícia");
  expect(recebidos[3]!.id).not.toBe(recebidos[2]!.id);
  expect(gravacoes.size).toBe(3);
});

it("descarta capacidade positiva que chegou de outra igreja mesmo com token igual", async () => {
  let entregar!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn()
    .mockImplementationOnce(() => new Promise<Response>(resolve => { entregar = resolve; }))
    .mockResolvedValueOnce(new Response(null, { status: 404 })));
  await montar();
  await montar("outra-igreja");
  await act(async () => entregar(Response.json({ solicitar: true, aprovar: true })));
  expect(host.querySelector("form")).toBeNull();
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it.each([200, 401, 403, 404, 503])("só mostra após resposta válida e trata %d sem erro na tela", async (status) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ solicitar: "true", aprovar: false }, { status })));
  await montar();
  expect(host.querySelector("form")).toBeNull();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(onExpired).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
});

it("oculta os controles em aba aberta quando a chave fecha e revalida sem navegar", async () => {
  vi.useFakeTimers();
  const transporte = vi.fn().mockResolvedValueOnce(Response.json({ solicitar: true, aprovar: false }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ solicitar: true, aprovar: false }));
  vi.stubGlobal("fetch", transporte);
  try {
    await montar();
    expect(host.querySelector("form")).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(host.querySelector("form")).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(host.querySelector("form")).not.toBeNull();
    expect(transporte).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});
