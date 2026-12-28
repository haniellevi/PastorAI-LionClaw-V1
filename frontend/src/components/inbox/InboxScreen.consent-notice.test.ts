// @vitest-environment jsdom
/**
 * CAP-13: aviso preventivo de envio bloqueado (`envioBloqueado`) e preservação
 * de rascunho/anexo quando o backend recusa o envio com 409 Conflict.
 *
 * Sem JSX (createElement): o tsconfig do Next usa jsx:"preserve".
 */
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/dashboard-api";
import { SessionExpiredError, type Conversation } from "@/lib/conversations-api";

const auth = vi.hoisted(() => ({
  token: "tok-cap13",
  status: "authenticated",
  user: { roles: ["pastor"] as string[], appUserId: "u-1", churchId: "igreja-sintetica-cap13" },
  expireSession: vi.fn(),
}));

vi.mock("@/lib/auth-context", () => ({ useAuth: () => auth }));

const apiMock = vi.hoisted(() => ({
  fetchConversations: vi.fn(),
  fetchInboxAgentStatus: vi.fn(),
  fetchMessages: vi.fn(),
  fetchConversationPhoto: vi.fn(),
  fetchInboxTransferTargets: vi.fn(),
  sendMessage: vi.fn(),
  sendMedia: vi.fn(),
}));

vi.mock("@/lib/conversations-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/conversations-api")>();
  return {
    ...actual,
    fetchConversations: apiMock.fetchConversations,
    fetchInboxAgentStatus: apiMock.fetchInboxAgentStatus,
    fetchMessages: apiMock.fetchMessages,
    fetchMessageWindow: async (token: string, convId: string, _options: unknown, signal: AbortSignal) => ({
      items: await apiMock.fetchMessages(token, convId, 200, signal),
      cursorSupported: false,
    }),
    fetchMessageMediaUrls: async () => ({}),
    fetchConversationPhoto: apiMock.fetchConversationPhoto,
    fetchInboxTransferTargets: apiMock.fetchInboxTransferTargets,
    sendMessage: apiMock.sendMessage,
    sendMedia: apiMock.sendMedia,
  };
});

const { InboxScreen } = await import("./InboxScreen");

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function makeConv(over: Partial<Conversation>): Conversation {
  return {
    id: "conv-1",
    telefone: "5500000000000",
    pessoaId: "p-1",
    nome: "Ana Souza",
    estado: "humano",
    ultimaMensagem: "Mensagem inicial",
    naoLidas: 0,
    assumidoPor: "u-1",
    assumidoPorNome: "Você",
    assumidoEm: null,
    esperaDesde: null,
    atualizadoEm: null,
    tipo: "contato",
    semInteresse: false,
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function setNativeInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function setupMatchMedia() {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

beforeEach(() => {
  setupMatchMedia();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  apiMock.fetchConversations.mockReset();
  apiMock.fetchInboxAgentStatus.mockReset();
  apiMock.fetchMessages.mockReset();
  apiMock.fetchConversationPhoto.mockReset();
  apiMock.fetchInboxTransferTargets.mockReset();
  apiMock.sendMessage.mockReset();
  apiMock.sendMedia.mockReset();

  apiMock.fetchInboxAgentStatus.mockResolvedValue({ configured: true, ativo: true, pausedByChurch: false });
  apiMock.fetchMessages.mockResolvedValue([]);
  apiMock.fetchConversationPhoto.mockResolvedValue(null);
  apiMock.fetchInboxTransferTargets.mockResolvedValue({ items: [], page: 1, pageSize: 200, total: 0 });
  auth.expireSession.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("InboxScreen — CAP-13 envioBloqueado e recusa 409", () => {
  it("exibe aviso apenas quando envioBloqueado === true e não inventa bloqueio para false/undefined", async () => {
    apiMock.fetchConversations.mockResolvedValue({
      items: [
        makeConv({ id: "c-true", nome: "Contato Bloqueado", envioBloqueado: true }),
        makeConv({ id: "c-false", nome: "Contato Liberado", envioBloqueado: false }),
        makeConv({ id: "c-undef", nome: "Contato Legado" }),
      ],
      page: 1,
      pageSize: 100,
      total: 3,
    });

    await act(async () => {
      root.render(h(InboxScreen));
    });
    await flush();

    expect(container.querySelector(".ib-banners")?.textContent).toContain("Envio manual bloqueado");

    const findConv = (nome: string) =>
      [...container.querySelectorAll<HTMLButtonElement>("button.conv")].find((b) =>
        b.textContent?.includes(nome),
      )!;

    await act(async () => {
      findConv("Contato Liberado").click();
    });
    await flush();
    expect(container.querySelector(".ib-banners")?.textContent).not.toContain("Envio manual bloqueado");

    await act(async () => {
      findConv("Contato Legado").click();
    });
    await flush();
    expect(container.querySelector(".ib-banners")?.textContent).not.toContain("Envio manual bloqueado");
  });

  it.each([
    ["aberto", { respostaManualDisponivel: true }, "Selecione uma pessoa. Assuma o atendimento para responder."],
    ["fechado", { respostaManualDisponivel: false }, "Selecione uma pessoa. A resposta sai pelo celular da igreja."],
    ["ainda sem resposta", null, "Selecione uma pessoa. A resposta sai pelo celular da igreja."],
  ])("a frase do topo segue o envio pelo painel: %s", async (_caso, status, texto) => {
    apiMock.fetchConversations.mockResolvedValue({ items: [], page: 1, pageSize: 100, total: 0 });
    if (status) apiMock.fetchInboxAgentStatus.mockResolvedValue({ configured: true, ativo: true, pausedByChurch: false, ...status });
    else apiMock.fetchInboxAgentStatus.mockReturnValue(new Promise(() => {}));

    await act(async () => {
      root.render(h(InboxScreen));
    });
    await flush();

    expect(container.querySelector(".ib-head .titles p")?.textContent).toBe(texto);
  });

  it.each([
    "Consentimento para envio não confirmado.",
    "Este contato pediu para não receber mensagens. Envio bloqueado.",
  ])("409 no envio de texto (%s) preserva rascunho, não atualiza snippet e mostra toast claro", async (detail) => {
    apiMock.fetchConversations.mockResolvedValue({
      items: [makeConv({ id: "c-block", nome: "Contato 409", ultimaMensagem: "Última recebida", envioBloqueado: true })],
      page: 1,
      pageSize: 100,
      total: 1,
    });
    apiMock.sendMessage.mockRejectedValue(new ApiError(409, detail));

    await act(async () => {
      root.render(h(InboxScreen));
    });
    await flush();

    const composer = container.querySelector<HTMLInputElement>('input[aria-label="Resposta ao contato"]')!;
    act(() => {
      setNativeInputValue(composer, "Texto preservado no 409");
    });

    await act(async () => {
      container.querySelector("form.thread-foot")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(apiMock.sendMessage).toHaveBeenCalledTimes(1);
    expect(composer.value).toBe("Texto preservado no 409");
    expect(container.querySelector(".ds-toast--err")?.textContent).toContain(detail);
    expect(container.querySelector(".ds-toast--err")?.textContent).toContain("Seu texto foi preservado.");
    expect(container.querySelector(".conv .snippet")?.textContent).toBe("Última recebida");
  });

  it("409 no envio de mídia preserva anexo e legenda, não atualiza snippet e mostra mensagem adequada", async () => {
    const detail = "Consentimento para envio não confirmado.";
    apiMock.fetchConversations.mockResolvedValue({
      items: [makeConv({ id: "c-media-409", nome: "Contato Mídia 409", ultimaMensagem: "Mensagem anterior", envioBloqueado: true })],
      page: 1,
      pageSize: 100,
      total: 1,
    });
    apiMock.sendMedia.mockRejectedValue(new ApiError(409, detail));

    await act(async () => {
      root.render(h(InboxScreen));
    });
    await flush();

    const fileInput = container.querySelector<HTMLInputElement>('.thread-foot input[type="file"]')!;
    const file = new File(["sintetico"], "aviso.txt", { type: "text/plain" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    act(() => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const composer = container.querySelector<HTMLInputElement>('input[aria-label="Resposta ao contato"]')!;
    act(() => {
      setNativeInputValue(composer, "Legenda preservada 409");
    });

    await act(async () => {
      container.querySelector("form.thread-foot")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(apiMock.sendMedia).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".attach-name")?.textContent).toBe("aviso.txt");
    expect(composer.value).toBe("Legenda preservada 409");
    expect(container.querySelector(".ds-toast--err")?.textContent).toContain(detail);
    expect(container.querySelector(".ds-toast--err")?.textContent).toContain("Seu texto e anexo foram preservados.");
    expect(container.querySelector(".conv .snippet")?.textContent).toBe("Mensagem anterior");
  });

  it("409 no envio de mídia sem legenda preserva anexo e informa bloqueio/preservação", async () => {
    const detail = "Consentimento para envio não confirmado.";
    apiMock.fetchConversations.mockResolvedValue({
      items: [makeConv({ id: "c-media-409-nocap", nome: "Contato Mídia Sem Legenda", ultimaMensagem: "Mensagem anterior", envioBloqueado: true })],
      page: 1,
      pageSize: 100,
      total: 1,
    });
    apiMock.sendMedia.mockRejectedValue(new ApiError(409, detail));

    await act(async () => {
      root.render(h(InboxScreen));
    });
    await flush();

    const fileInput = container.querySelector<HTMLInputElement>('.thread-foot input[type="file"]')!;
    const file = new File(["sintetico"], "comprovante.txt", { type: "text/plain" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    act(() => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await act(async () => {
      container.querySelector("form.thread-foot")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(apiMock.sendMedia).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".attach-name")?.textContent).toBe("comprovante.txt");
    const toast = container.querySelector(".ds-toast--err")?.textContent ?? "";
    expect(toast).toContain(detail);
    expect(toast).toContain("Seu anexo foi preservado.");
    expect(container.querySelector(".conv .snippet")?.textContent).toBe("Mensagem anterior");
  });

  it.each([
    ["ApiError 5xx", new ApiError(502, "Falha no provedor")],
    ["erro de rede", new Error("rede indisponível")],
  ])("%s no envio de mídia avisa para verificar a conversa antes de tentar novamente e preserva anexo", async (_label, failure) => {
    apiMock.fetchConversations.mockResolvedValue({
      items: [makeConv({ id: "c-media-ambig", nome: "Contato Falha Ambígua", ultimaMensagem: "Mensagem anterior", envioBloqueado: false })],
      page: 1,
      pageSize: 100,
      total: 1,
    });
    apiMock.sendMedia.mockRejectedValue(failure);

    await act(async () => {
      root.render(h(InboxScreen));
    });
    await flush();

    const fileInput = container.querySelector<HTMLInputElement>('.thread-foot input[type="file"]')!;
    const file = new File(["sintetico"], "documento.txt", { type: "text/plain" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    act(() => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const composer = container.querySelector<HTMLInputElement>('input[aria-label="Resposta ao contato"]')!;
    act(() => {
      setNativeInputValue(composer, "Legenda em falha ambígua");
    });

    await act(async () => {
      container.querySelector("form.thread-foot")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(apiMock.sendMedia).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".attach-name")?.textContent).toBe("documento.txt");
    expect(composer.value).toBe("Legenda em falha ambígua");
    const toast = container.querySelector(".ds-toast--err")?.textContent ?? "";
    expect(toast).toContain("Não foi possível confirmar o envio da mídia.");
    expect(toast).toContain("Seu texto e anexo foram preservados.");
    expect(toast).toContain("Verifique a conversa antes de tentar novamente.");
    expect(container.querySelector(".conv .snippet")?.textContent).toBe("Mensagem anterior");
  });

  it("SessionExpiredError no envio de mídia mantém fluxo de sessão expirada sem toast de erro", async () => {
    apiMock.fetchConversations.mockResolvedValue({
      items: [makeConv({ id: "c-media-401", nome: "Contato Sessão Expirada", ultimaMensagem: "Mensagem anterior", envioBloqueado: false })],
      page: 1,
      pageSize: 100,
      total: 1,
    });
    apiMock.sendMedia.mockRejectedValue(new SessionExpiredError());

    await act(async () => {
      root.render(h(InboxScreen));
    });
    await flush();

    const fileInput = container.querySelector<HTMLInputElement>('.thread-foot input[type="file"]')!;
    const file = new File(["sintetico"], "sessao.txt", { type: "text/plain" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    act(() => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await act(async () => {
      container.querySelector("form.thread-foot")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(auth.expireSession).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".ds-toast--err")).toBeNull();
  });
});
