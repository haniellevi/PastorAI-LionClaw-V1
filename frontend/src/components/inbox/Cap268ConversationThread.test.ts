// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";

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
  telefone: "00000000000",
  pessoaId: "p1",
  nome: "Contato fictício",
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


it.each([
  [false, "me", true],
  [true, "me", false],
  [undefined, "me", false],
  [true, "outro", true],
] as const)("permite escrever segundo disponibilidade %s e titular %s", (available, holder, disabled) => {
  render(conv({ estado: "humano", assumidoPor: holder }), "active", [], {
    manualReplyAvailable: available,
  });
  expect(container.querySelector<HTMLInputElement>('input[aria-label="Resposta ao contato"]')?.disabled).toBe(disabled);
  if (available === false && holder === "me") expect(container.querySelector<HTMLInputElement>('input[aria-label="Resposta ao contato"]')?.placeholder).toBe("Envio fechado");
  expect(container.textContent?.includes("O envio pelo painel está fechado.")).toBe(
    holder === "me" && available !== true,
  );
});
