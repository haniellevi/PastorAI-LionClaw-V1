// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PerfilScreen } from "./PerfilScreen";

const lab = vi.hoisted(() => ({
  auth: {
    status: "authenticated", token: "sessao-ficticia",
    user: { appUserId: "pessoa-ficticia", churchId: "igreja-ficticia", roles: ["operador"], nome: "Pessoa Fictícia" },
    expireSession: vi.fn(),
  },
  hidden: false, fetch: vi.fn(),
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => lab.auth }));
vi.mock("@/lib/hidden-features", () => ({ isHidden: () => lab.hidden }));
vi.mock("@/lib/dashboard-api", async original => ({
  ...(await original<typeof import("@/lib/dashboard-api")>()), authedFetch: lab.fetch,
}));
vi.mock("@/components/prayer/PrayerRegistration", () => ({ ScopedPrayerRegistration: () => null }));
vi.mock("./AgentIdentityConfirmation", () => ({ AgentIdentityConfirmation: () => null }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const rota = "/enviar/pedidos-lideranca/meus?page=1&pageSize=20";
const pedido = {
  id: "pedido", candidato: "Pessoa Indicada", celula_id: "celula-alvo",
  celula_nome: "Célula Antiga", nome: null, bairro: null, cobertura: null,
  situacao: "rejeitada", criada_em: "2026-12-28T00:00:00Z", decidida_em: "2026-12-28T11:00:00Z",
  motivo_recusa: "Converse com a equipe.",
};
const pageOf = (...items: (typeof pedido | (Omit<typeof pedido, "candidato" | "celula_id" | "celula_nome"> & {
  candidato: null; celula_id: null; celula_nome: null;
}))[]) => Response.json({ items, total: items.length, page: 1, pageSize: 20 });

let host: HTMLDivElement;
let root: Root;
const history = () => host.querySelector('[aria-label="Meus pedidos de liderança"]');
const render = () => act(async () => root.render(<PerfilScreen />));
async function refresh() {
  const button = history()?.querySelector("button");
  expect(button).not.toBeNull();
  await act(async () => button!.click());
}

beforeEach(() => {
  lab.auth.status = "authenticated";
  lab.auth.token = "sessao-ficticia";
  lab.auth.user.appUserId = "pessoa-ficticia";
  lab.hidden = false;
  lab.fetch.mockReset();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); });

it.each(["operador", "lider_consol", "membro"])("%s lê só o próprio histórico pelo Perfil", async role => {
  lab.auth.user.roles = [role];
  lab.fetch.mockResolvedValueOnce(pageOf(pedido));
  await render();
  expect(history()?.textContent).toContain("Converse com a equipe.");
  expect(history()?.textContent).toContain("Rejeitada");
  expect(history()?.textContent).not.toMatch(/Aprovar|Cancelar|Reenviar|Solicitar/);
  expect(lab.fetch).toHaveBeenCalledExactlyOnceWith("sessao-ficticia", rota, expect.objectContaining({ cache: "no-store" }));
});

it("troca nomes indisponíveis pelo texto neutro sem perder o tipo nem o motivo", async () => {
  lab.fetch.mockResolvedValueOnce(pageOf(pedido)).mockResolvedValueOnce(pageOf({
    ...pedido, candidato: null, celula_id: null, celula_nome: null,
  }));
  await render();
  await refresh();
  expect(history()?.textContent).toContain("Nomeação de líder");
  expect(history()?.textContent).toContain("Célula indisponível");
  expect(history()?.textContent).toContain("Ficha indisponível");
  expect(history()?.textContent).toContain("Converse com a equipe.");
  expect(history()?.textContent).not.toMatch(/Célula Antiga|Pessoa Indicada|celula-alvo/);
});

it.each([403, 404, 503])("retira o histórico já lido após resposta %s", async status => {
  lab.fetch.mockResolvedValueOnce(pageOf(pedido)).mockResolvedValueOnce(new Response(null, { status }));
  await render();
  expect(history()?.textContent).toContain("Converse com a equipe.");
  await refresh();
  expect(host.textContent).not.toContain("Converse com a equipe.");
});

it("ignora a resposta da conta anterior e não carrega quando oculto ou sem sessão ativa", async () => {
  let finish!: (response: Response) => void;
  lab.fetch.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(pageOf());
  await render();
  lab.auth.token = "outra-sessao";
  lab.auth.user.appUserId = "outra-pessoa";
  await render();
  await act(async () => finish(pageOf(pedido)));
  expect(history()).toBeNull();
  lab.hidden = true;
  await render();
  lab.hidden = false;
  lab.auth.status = "loading";
  await render();
  expect(history()).toBeNull();
  expect(lab.fetch).toHaveBeenCalledTimes(2);
});
