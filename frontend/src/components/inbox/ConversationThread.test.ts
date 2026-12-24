// @vitest-environment jsdom
/**
 * CONV-AI-1: a thread do inbox nunca promete atendimento da IA + ação enganosa de
 * "Assumir (pausar IA)" para um contato "sem interesse" — a IA já está suspensa
 * no backend. O fluxo normal (contato comum) permanece exatamente igual.
 *
 * Sem JSX (createElement): o tsconfig do Next usa jsx:"preserve".
 */
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ChatMessage, Conversation } from "@/lib/conversations-api";

import { ConversationThread } from "./ConversationThread";
import type { AgentAvailability } from "./conversation-format";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const conv = (over: Partial<Conversation>): Conversation => ({
  id: "c1",
  telefone: "5511987654321",
  pessoaId: "p1",
  nome: "Ana Souza",
  estado: "ia",
  ultimaMensagem: "Bom dia!",
  naoLidas: 0,
  assumidoPor: null,
  assumidoPorNome: null,
  assumidoEm: null,
  esperaDesde: null,
  atualizadoEm: null,
  tipo: "contato",
  semInteresse: false,
  ...over,
});

let container: HTMLDivElement;
let root: Root;

function render(
  conversation: Conversation,
  agentAvailability: AgentAvailability = "active",
  messages: ChatMessage[] = [],
  overrides: Partial<Parameters<typeof ConversationThread>[0]> = {},
) {
  act(() => {
    root.render(
      h(ConversationThread, {
        conversation,
        selfId: "me",
        recordingContext: {},
        holderName: null,
        degraded: false,
        agentAvailability,
        busy: false,
        conflict: null,
        messages,
        messagesLoading: false,
        messagesInitialized: true,
        panelOpen: false,
        isAdmin: false,
        avatarUrl: null,
        onAssume: () => {},
        onReturn: () => {},
        onSend: async () => true,
        draft: "",
        sendingText: false,
        onDraftChange: () => {},
        onSendMedia: async () => true,
        onTogglePanel: () => {},
        onDelete: () => {},
        onTransfer: () => {},
        ...overrides,
      }),
    );
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("ConversationThread — sem interesse ⇒ IA pausada (CONV-AI-1)", () => {
  it("contato normal (estado ia): 'Sem atendente', a quem a IA responde e o convite para assumir", () => {
    render(conv({ semInteresse: false, estado: "ia" }));
    const text = container.textContent ?? "";
    expect(text).toContain("Sem atendente");
    expect(text).toContain("Assumir atendimento");
    expect(text).toContain("A IA só responde aos telefones da equipe da igreja. Se esta pessoa precisa de resposta, assuma o atendimento.");
  });

  it("sem interesse: 'IA pausada', 'Assumir atendimento' e sem 'pausar IA'", () => {
    render(conv({ semInteresse: true, estado: "ia" }));
    const text = container.textContent ?? "";
    expect(text).toContain("IA pausada");
    expect(text).not.toContain("Sem atendente");
    // Ação NÃO enganosa: não promete "pausar IA" (não há IA ativa para pausar).
    expect(text).toContain("Assumir atendimento");
    expect(text).not.toContain("pausar IA");
    expect(text).toContain("pausada para este contato");
    // A ação de assumir continua disponível (humano ainda pode responder).
    const assume = container.querySelector('[aria-label="Assumir atendimento"]');
    expect(assume).not.toBeNull();
  });

  it("sem interesse sob meu atendimento: 'Encerrar atendimento', nunca 'Devolver para a IA'", () => {
    // Humano assumiu um contato sem interesse: o release NÃO promete devolver
    // para uma IA que o backend mantém suprimida (espelha o fix do 'Assumir').
    render(conv({ semInteresse: true, estado: "humano", assumidoPor: "me" }));
    const text = container.textContent ?? "";
    expect(text).toContain("Encerrar atendimento");
    expect(text).not.toContain("Devolver para a IA");
    expect(container.querySelector('[aria-label="Encerrar atendimento"]')).not.toBeNull();
  });

  it("contato normal sob meu atendimento mantém 'Devolver para a IA'", () => {
    render(conv({ semInteresse: false, estado: "humano", assumidoPor: "me" }));
    const text = container.textContent ?? "";
    expect(text).toContain("Devolver para a IA");
    expect(text).not.toContain("Encerrar atendimento");
  });

  it("sem interesse sob OUTRO líder: botão desabilitado usa 'Assumir atendimento', nunca 'pausar IA'", () => {
    // Held-by-other: o botão fica DESABILITADO (não muda handoff/permissão), mas
    // o rótulo não pode prometer "pausar IA" — a IA já está suprimida no backend.
    render(conv({ semInteresse: true, estado: "humano", assumidoPor: "outro-lider" }));
    const text = container.textContent ?? "";
    expect(text).toContain("Assumir atendimento");
    expect(text).not.toContain("pausar IA");
    const assume = container.querySelector('[aria-label="Assumir atendimento"]');
    expect(assume).not.toBeNull();
    expect((assume as HTMLButtonElement).disabled).toBe(true);
  });

  it("agente global inativo mostra 'IA pausada pela igreja' e não promete pausar novamente", () => {
    render(conv({ semInteresse: false, estado: "ia" }), "paused_by_church");
    const text = container.textContent ?? "";
    expect(text).toContain("IA pausada pela igreja");
    expect(text).not.toContain("Sem atendente");
    expect(text).toContain("O agente está pausado pela igreja");
    expect(text).toContain("Assumir atendimento");
    expect(text).not.toContain("Assumir (pausar IA)");
  });

  it("atendimento humano não oferece devolução para agente global inativo", () => {
    render(
      conv({ semInteresse: false, estado: "humano", assumidoPor: "me" }),
      "paused_by_church",
    );
    const text = container.textContent ?? "";
    expect(text).toContain("Encerrar atendimento");
    expect(text).not.toContain("Devolver para a IA");
  });

  it("estado global desconhecido não exibe 'Sem atendente'", () => {
    render(conv({ semInteresse: false, estado: "ia" }), "unknown");
    const text = container.textContent ?? "";
    expect(text).toContain("Estado da IA indisponível");
    expect(text).not.toContain("Sem atendente");
    expect(text).toContain("Assumir atendimento");
  });
});


it("renders the server pastoral marker as text without media controls", () => {
  render(conv({ ultimaMensagem: "Mensagem pastoral protegida" }), "active", [{
    id: "private-synthetic", direcao: "in", autor: "contato", autorNome: null,
    tipo: "texto", texto: "Mensagem pastoral protegida",
    mediaUrl: null, mediaMime: null, mediaNome: null, criadoEm: "2026-10-18T12:00:00Z",
  }]);
  expect(container.querySelector('[role="note"][aria-label="Mensagem pastoral protegida"]')).not.toBeNull();
  expect(container.textContent).toContain("Encaminhe o atendimento ao pastor.");
  expect(container.querySelector(".msg-img, audio, a[download]")).toBeNull();
});

it("exibe conteúdo entregue pelo servidor sem inferir leitura pelo papel", () => {
  render(conv({}), "active", [{
    id: "authorized", direcao: "in", autor: "contato", autorNome: null,
    tipo: "texto", texto: "Oração sintética autorizada", mediaUrl: null,
    mediaMime: null, mediaNome: null, criadoEm: "2026-10-18T12:00:00Z",
  }]);
  expect(container.textContent).toContain("Oração sintética autorizada");
  expect(container.textContent).not.toContain("Encaminhe o atendimento ao pastor.");
});

it("foca o cabeçalho só ao abrir/trocar e anuncia novas entradas sem reler histórico", () => {
  const message = (id: string): ChatMessage => ({
    id, direcao: "in", autor: "contato", autorNome: null, tipo: "texto",
    texto: "Texto sintético", mediaUrl: null, mediaMime: null, mediaNome: null,
    criadoEm: "2026-10-20T12:00:00Z",
  });
  render(conv({}), "active", [message("one")]);
  expect(document.activeElement).toBe(container.querySelector("h2"));
  const status = () => container.querySelector('.thread-head [role="status"]')?.textContent;
  expect(status()).toBe("");
  const history = container.querySelector<HTMLElement>('[aria-label="Histórico da conversa"]')!;
  history.focus();
  render(conv({}), "active", [message("older"), message("one")]);
  expect(status()).toBe("");
  expect(document.activeElement).toBe(history);
  render(conv({}), "active", [message("older"), message("one"), message("two")]);
  expect(status()).toBe("1 nova mensagem recebida.");
  expect(document.activeElement).toBe(history);
  render(conv({}), "active", [message("older"), message("one"), message("two")]);
  expect(status()).toBe("1 nova mensagem recebida.");
  render(conv({ id: "c2" }), "active", [message("other")]);
  expect(status()).toBe("");
  expect(document.activeElement).toBe(container.querySelector("h2"));
});


it("anuncia a primeira entrada numa conversa vazia e repete avisos iguais só para IDs novos", () => {
  const message: ChatMessage = {
    id: "new-one", direcao: "in", autor: "contato", autorNome: null, tipo: "texto",
    texto: "Texto sintético", mediaUrl: null, mediaMime: null, mediaNome: null,
    criadoEm: "2026-10-20T12:00:00Z",
  };
  render(conv({}));
  render(conv({}), "active", [message]);
  const status = container.querySelector('.thread-head [role="status"]')!;
  expect(status.textContent).toBe("1 nova mensagem recebida.");
  const first = status.firstChild;
  render(conv({}), "active", [message, { ...message, id: "new-two" }]);
  expect(status.textContent).toBe("1 nova mensagem recebida.");
  expect(status.firstChild).not.toBe(first);
  const second = status.firstChild;
  render(conv({}), "active", [message, { ...message, id: "new-two" }]);
  expect(status.firstChild).toBe(second);
});

it.each([true, false])("anuncia envio e resultado sem conteúdo privado (sucesso=%s)", async (ok) => {
  let finish!: (result: boolean) => void;
  const pending = new Promise<boolean>((resolve) => { finish = resolve; });
  render(conv({ estado: "humano", assumidoPor: "me" }), "active", [], {
    draft: "Resposta sintética", onSend: () => pending,
  });
  act(() => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  const status = container.querySelector('.thread-head [role="status"]')!;
  expect(status.textContent).toBe("Enviando mensagem…");
  await act(async () => finish(ok));
  expect(status.textContent).toBe(ok ? "Mensagem enviada." : "Não foi possível enviar a mensagem. Tente novamente.");
  expect(status.textContent).not.toContain("Resposta sintética");
});

it("aguarda o snapshot inicial e silencia histórico após retry", () => {
  const message = (id: string): ChatMessage => ({
    id, direcao: "in", autor: "contato", autorNome: null, tipo: "texto",
    texto: "Texto sintético", mediaUrl: null, mediaMime: null, mediaNome: null,
    criadoEm: "2026-10-20T12:00:00Z",
  });
  const status = () => container.querySelector('.thread-head [role="status"]')?.textContent;
  render(conv({}), "active", [], { messagesInitialized: false });
  render(conv({}), "active", [], { messagesInitialized: false, messagesLoading: true });
  render(conv({}), "active", [message("history")]);
  expect(status()).toBe("");
  render(conv({}), "active", [message("history"), message("new")]);
  expect(status()).toBe("1 nova mensagem recebida.");
  render(conv({}), "active", [], { messagesInitialized: false, messagesError: "Falha sintética" });
  render(conv({}), "active", [], { messagesInitialized: false, messagesLoading: true });
  render(conv({}), "active", [message("history"), message("new"), message("retry-history")]);
  expect(status()).toBe("");
  render(conv({}), "active", [message("history"), message("new"), message("retry-history"), message("after-retry")]);
  expect(status()).toBe("1 nova mensagem recebida.");
});

describe("ConversationThread — anotação interna da fila", () => {
  // Formato gravado pelo servidor em POST /work-queue/{id}/message, que não envia nada.
  const anotacao: ChatMessage = {
    id: "nota", direcao: "out", autor: "humano", autorNome: null, tipo: "texto",
    texto: "Ana Lima [Pastor]: Ligar na sexta", mediaUrl: null, mediaMime: null, mediaNome: null,
    criadoEm: "2026-12-14T12:00:00Z",
  };
  const balao = (over: Partial<ChatMessage> = {}) => {
    render(conv({}), "active", [{ ...anotacao, ...over }]);
    return container.querySelector(".msg")!.textContent;
  };

  it.each([
    "Admin", "Pastor", "Líder G12", "Líder de Consolidação", "Líder de Célula",
    "Líder de Multiplicação", "Membro",
  ])("avisa que a anotação de %s não foi enviada", (papel) => {
    const texto = `Ana Lima [${papel}]: Ligar na sexta`;
    expect(balao({ texto })).toContain(`Anotação interna — não enviada${texto}`);
  });

  it.each<[string, Partial<ChatMessage>]>([
    ["resposta enviada pelo painel", { autorNome: "Ana Lima" }],
    ["mensagem enviada pelo celular da igreja", { texto: "Oi, Bia! O culto é às 19h." }],
    ["mensagem do celular com colchetes", { texto: "Culto [sexta]: às 19h" }],
    ["legenda de foto do celular da igreja", { tipo: "imagem" }],
    ["nome e papel sem dois-pontos", { texto: "Ana Lima [Pastor] liga na sexta" }],
    ["mensagem do celular que cita a anotação", { texto: "Veja:\nAna Lima [Pastor]: Ligar na sexta" }],
    ["mensagem recebida", { direcao: "in", autor: "contato" }],
    ["resposta da IA", { autor: "ia" }],
  ])("não marca %s como anotação", (_nome, over) => {
    expect(balao(over)).not.toContain("Anotação interna");
  });
});

describe("ConversationThread — envio pelo painel fechado", () => {
  const AVISO = "O envio pelo painel está fechado para quem não é da equipe. A resposta sai pelo celular da igreja.";

  it("avisa assim que a conversa é minha, antes de escrever, sem travar o campo", () => {
    render(conv({ estado: "humano", assumidoPor: "me" }), "active", [], { draft: "Rascunho guardado" });
    const aviso = [...container.querySelectorAll('.ib-banners .ds-banner--warning[role="status"]')];
    expect(aviso.map((el) => el.textContent)).toEqual([AVISO]);
    const campo = container.querySelector<HTMLInputElement>('input[aria-label="Resposta ao contato"]')!;
    expect(campo.disabled).toBe(false);
    expect(campo.value).toBe("Rascunho guardado");
  });

  it("não aparece antes de assumir, com outro líder nem com o WhatsApp fora do ar", () => {
    render(conv({ estado: "ia" }));
    expect(container.textContent).not.toContain(AVISO);
    render(conv({ estado: "humano", assumidoPor: "outro-lider" }));
    expect(container.textContent).not.toContain(AVISO);
    render(conv({ estado: "humano", assumidoPor: "me" }), "active", [], { degraded: true });
    expect(container.textContent).not.toContain(AVISO);
    expect(container.textContent).toContain("WhatsApp indisponível");
  });
});

describe("ConversationThread — aviso CAP-13 (envioBloqueado)", () => {
  it("exibe DsBanner warning acessível quando envioBloqueado === true", () => {
    render(conv({ envioBloqueado: true, estado: "humano", assumidoPor: "me" }));
    const banners = [...container.querySelectorAll('.ib-banners .ds-banner--warning[role="status"]')];
    expect(banners.some((el) => /Envio manual bloqueado/i.test(el.textContent ?? ""))).toBe(true);
    expect(banners.some((el) => /consentimento|opt-out/i.test(el.textContent ?? ""))).toBe(true);
  });

  it("não inventa bloqueio quando envioBloqueado é false ou undefined", () => {
    render(conv({ envioBloqueado: false }));
    expect(container.querySelector(".ib-banners .ds-banner--warning")).toBeNull();
    expect(container.textContent).not.toContain("Envio manual bloqueado");

    render(conv({ envioBloqueado: undefined }));
    expect(container.querySelector(".ib-banners .ds-banner--warning")).toBeNull();
    expect(container.textContent).not.toContain("Envio manual bloqueado");
  });

  it("mantém o banner de consentimento/opt-out separado do banner de WhatsApp degradado", () => {
    render(conv({ envioBloqueado: true, estado: "humano", assumidoPor: "me" }), "active", [], {
      degraded: true,
    });
    expect(container.querySelectorAll(".ib-banners .ds-banner--warning")).toHaveLength(1);
    expect(container.querySelectorAll(".ib-banners .ds-banner--degraded")).toHaveLength(1);
  });

  it("preserva anexo e rascunho quando onSendMedia falha (ex.: 409)", async () => {
    let finish!: (ok: boolean) => void;
    const pending = new Promise<boolean>((resolve) => { finish = resolve; });
    render(conv({ envioBloqueado: true, estado: "humano", assumidoPor: "me" }), "active", [], {
      draft: "Legenda preservada",
      onSendMedia: () => pending,
    });
    const fileInput = container.querySelector<HTMLInputElement>('.thread-foot input[type="file"]')!;
    const file = new File(["conteudo-sintetico"], "comprovante.txt", { type: "text/plain" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    act(() => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector(".attach-name")?.textContent).toBe("comprovante.txt");

    act(() => {
      container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => { finish(false); });

    expect(container.querySelector(".attach-name")?.textContent).toBe("comprovante.txt");
    expect((container.querySelector('input[aria-label="Resposta ao contato"]') as HTMLInputElement).value).toBe("Legenda preservada");
  });
});
