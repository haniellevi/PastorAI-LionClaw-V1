// @vitest-environment jsdom
/**
 * Destinatários da Agenda: o cartão só guarda quem vai receber. O envio está
 * desligado no servidor, e a tela precisa dizer isso com e sem lista.
 *
 * Sem JSX (createElement): o tsconfig do Next usa jsx:"preserve".
 */
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AlertRecipient } from "@/lib/calendar-api";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  auth: { user: { roles: ["admin"] }, token: "tok", expireSession: () => undefined },
  fetchAlertRecipients: vi.fn(),
}));

vi.mock("@/lib/auth-context", () => ({ useAuth: () => api.auth }));
vi.mock("@/lib/calendar-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/calendar-api")>()),
  fetchAlertRecipients: api.fetchAlertRecipients,
}));

const { AlertRecipientsCard } = await import("./AlertRecipientsCard");

const AVISO = "Guarde aqui quem vai receber os avisos da Agenda por WhatsApp. Por enquanto, nenhum aviso é enviado.";

let container: HTMLDivElement;
let root: Root;

async function render(recipients: AlertRecipient[]) {
  api.fetchAlertRecipients.mockResolvedValue(recipients);
  await act(async () => { root.render(h(AlertRecipientsCard)); });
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

describe("AlertRecipientsCard", () => {
  it("com destinatário, diz que nenhum aviso é enviado por enquanto", async () => {
    await render([{ id: "r1", nome: "Pessoa Exemplo", telefone: "5500000000001", ativo: true }]);
    expect(container.textContent).toContain(AVISO);
    expect(container.textContent).toContain("Pessoa Exemplo");
  });

  it("sem destinatário, não dá a entender que falta só cadastrar alguém", async () => {
    await render([]);
    expect(container.textContent).toContain(AVISO);
    expect(container.textContent).toContain("Nenhum destinatário configurado.");
    expect(container.textContent).not.toContain("Sem destinatário, a Agenda não envia avisos");
  });
});
