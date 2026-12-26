// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  listIgrejas: vi.fn(),
  fetchMetrics: vi.fn(),
  listPlanos: vi.fn(),
  createIgreja: vi.fn(),
  logout: vi.fn(),
}));

vi.mock("@/lib/admin-auth-context", () => ({
  useAdminAuth: () => ({
    admin: { email: "master@example.invalid", nome: "Master" },
    token: "tok-admin",
    logout: api.logout,
  }),
}));

vi.mock("@/lib/admin-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/admin-api")>();
  return {
    ...actual,
    listIgrejas: api.listIgrejas,
    fetchMetrics: api.fetchMetrics,
    listPlanos: api.listPlanos,
    createIgreja: api.createIgreja,
  };
});

vi.mock("./CreateIgrejaModal", () => ({
  CreateIgrejaModal: ({ onSubmit }: { onSubmit: (input: { nome: string; adminNome: string; adminEmail: string }) => void }) => (
    <button
      type="button"
      onClick={() => onSubmit({ nome: "Igreja Exemplo", adminNome: "Admin Exemplo", adminEmail: "admin@example.invalid" })}
    >
      Confirmar criação sintética
    </button>
  ),
}));

import { AdminConsole } from "./AdminConsole";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

beforeEach(() => {
  api.listIgrejas.mockReset().mockResolvedValue([]);
  api.fetchMetrics.mockReset().mockResolvedValue({
    totalIgrejas: 0,
    porStatus: { ativa: 0, aguardando_aprovacao: 0, suspensa: 0, inadimplente: 0 },
    mrr: 0,
    custoIaTotal: 0,
  });
  api.listPlanos.mockReset().mockResolvedValue([]);
  api.createIgreja.mockReset();
  api.logout.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("AdminConsole aviso do convite na criação de igreja", () => {
  it("quando o envio é inconclusivo, confirma o acesso e orienta conferir o recebimento", async () => {
    api.createIgreja.mockResolvedValue({ igrejaId: "i-1", adminUsuarioId: "a-1", emailEnviado: false });
    act(() => root.render(<AdminConsole />));
    await flush();
    const abrir = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Provisionar igreja"))!;
    act(() => abrir.click());
    await flush();
    const confirmar = [...container.querySelectorAll("button")].find((b) => b.textContent === "Confirmar criação sintética")!;
    await act(async () => confirmar.click());
    await flush();
    const aviso = container.querySelector('[role="status"]')?.textContent ?? "";
    expect(aviso).toBe(
      'Igreja "Igreja Exemplo" criada e acesso do administrador criado, mas o envio do e-mail não foi confirmado. Por enquanto, o envio é restrito a endereços liberados. Confira se a pessoa recebeu o convite e, se precisar, reenvie pela página da igreja.',
    );
    expect(aviso).not.toContain("—");
    expect(aviso).not.toMatch(/configurad|servidor/i);
  });

  it("quando o e-mail sai, confirma o envio sem travessão", async () => {
    api.createIgreja.mockResolvedValue({ igrejaId: "i-1", adminUsuarioId: "a-1", emailEnviado: true });
    act(() => root.render(<AdminConsole />));
    await flush();
    const abrir = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Provisionar igreja"))!;
    act(() => abrir.click());
    await flush();
    const confirmar = [...container.querySelectorAll("button")].find((b) => b.textContent === "Confirmar criação sintética")!;
    await act(async () => confirmar.click());
    await flush();
    const aviso = container.querySelector('[role="status"]')?.textContent ?? "";
    expect(aviso).toBe('Igreja "Igreja Exemplo" criada e convite enviado ao administrador.');
  });
});
