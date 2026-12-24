// @vitest-environment jsdom
/**
 * Sair da Gestão com permissões não salvas: a pergunta vem antes de encerrar a
 * sessão, uma vez só, e cancelar mantém a pessoa dentro com o rascunho.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  token: "tok-sintetico",
  user: { nome: "Administradora Fictícia", roles: ["admin"], isOwner: true },
  logout: vi.fn(),
  expireSession: vi.fn(),
}));
const setMatrix = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-context", () => ({ useAuth: () => auth }));
vi.mock("@/lib/permissions-context", () => ({ usePermissions: () => ({ setMatrix }) }));
vi.mock("@/lib/roles-api", async (original) => ({
  ...(await original<typeof import("@/lib/roles-api")>()),
  fetchPermissions: async () => ({ pastor: ["dashboard", "inbox"] }),
}));
vi.mock("./Topbar", () => ({ Topbar: () => null }));
vi.mock("./ScreenView", async () => {
  const { PermissoesScreen } = await import("@/components/config/PermissoesScreen");
  return { ScreenView: ({ route }: { route: string }) => (route === "permissoes" ? <PermissoesScreen /> : <p>{route}</p>) };
});

const { AdminAppShell } = await import("./AdminAppShell");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const conversas = () => container.querySelector<HTMLInputElement>('input[aria-label="Pastor vê Conversas"]');
const sair = () => act(async () => {
  container.querySelector<HTMLButtonElement>('button[aria-label="Sair"]')!.click();
  // jsdom entrega popstate e hashchange em tarefas separadas.
  await new Promise((ok) => setTimeout(ok, 30));
});

beforeEach(async () => {
  auth.logout.mockReset().mockResolvedValue(undefined);
  window.matchMedia ??= ((media: string) =>
    ({ matches: false, media, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  window.history.replaceState(null, "", "/gestao#permissoes");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root.render(<AdminAppShell />); });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

it("cancelar segura a saída: a sessão continua e o rascunho fica", async () => {
  const pergunta = vi.spyOn(window, "confirm").mockReturnValue(false);
  await act(async () => { conversas()!.click(); });
  await sair();
  expect(pergunta).toHaveBeenCalledTimes(1);
  expect(auth.logout).not.toHaveBeenCalled();
  expect(window.location.hash).toBe("#permissoes");
  expect(conversas()?.checked).toBe(false);

  // Cancelar não solta a proteção: a próxima saída pergunta de novo.
  await sair();
  expect(pergunta).toHaveBeenCalledTimes(2);
  expect(auth.logout).not.toHaveBeenCalled();
});

it("aceitar encerra a sessão sem perguntar outra vez", async () => {
  const pergunta = vi.spyOn(window, "confirm").mockReturnValue(true);
  await act(async () => { conversas()!.click(); });
  await sair();
  expect(auth.logout).toHaveBeenCalledExactlyOnceWith({ revokeServer: true });
  expect(pergunta).toHaveBeenCalledTimes(1);
});

it("sem rascunho, sai direto", async () => {
  const pergunta = vi.spyOn(window, "confirm");
  await sair();
  expect(auth.logout).toHaveBeenCalledTimes(1);
  expect(pergunta).not.toHaveBeenCalled();
});
