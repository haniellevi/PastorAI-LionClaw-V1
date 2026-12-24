// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, type TeamLookupMember } from "@/lib/dashboard-api";
import type { AssignmentTrack } from "@/lib/consolidacao-api";
import { getConsolidation, upsertConsolidation } from "@/lib/consolidacao-store";

const state = vi.hoisted(() => ({
  self: "candidate",
  roles: ["lider_celula"],
  fetch: vi.fn(),
  answer: vi.fn(),
  invite: vi.fn(),
  assign: vi.fn(),
  expire: vi.fn(),
}));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    token: "synthetic-token",
    user: { appUserId: state.self, roles: state.roles },
    expireSession: state.expire,
  }),
}));
vi.mock("@/lib/consolidacao-api", async (original) => ({
  ...(await original<typeof import("@/lib/consolidacao-api")>()),
  fetchInvitations: state.fetch,
  answerInvitation: state.answer,
  inviteConsolidador: state.invite,
  assignConsolidador: state.assign,
}));
const { AssignmentPanel } = await import("./AssignmentPanel");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
const track: AssignmentTrack = {
  id: "track",
  pessoaId: "person",
  pessoaNome: "Pessoa fictícia",
  responsavelId: "old",
  prazoConexao: null,
  etapasConfirmadas: [],
  tiposNecessarios: ["fonovisita"],
  convite: {
    id: "invite",
    consolidacaoId: "track",
    responsavelId: "candidate",
    status: "atribuida",
    prazoAceite: "2099-10-18T18:00:00Z",
    autoatribuicao: false,
  },
};
beforeEach(() => {
  vi.clearAllMocks();
  state.self = "candidate";
  state.roles = ["lider_celula"];
  state.fetch.mockResolvedValue({ available: true, items: [track], nextCursor: null });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const render = async (team: TeamLookupMember[] = []) => {
  await act(async () => {
    root.render(<AssignmentPanel team={team} />);
  });
};
const button = (text: string) =>
  Array.from(container.querySelectorAll("button")).find((el) => el.textContent?.includes(text));

it.each([true, false])("destinatário responde ao convite, aceite=%s", async (aceitar) => {
  state.answer.mockResolvedValue({ ...track.convite, status: aceitar ? "aceita" : "recusada" });
  await render();
  expect(container.textContent).toContain("Responsável atual");
  await act(async () => {
    button(aceitar ? "Aceitar fonovisita" : "Recusar convite")!.click();
  });
  expect(state.answer).toHaveBeenCalledWith("synthetic-token", track.convite, aceitar);
  expect(state.fetch).toHaveBeenCalledTimes(2);
  expect(container.querySelector('[role="status"]')?.textContent).toContain(
    aceitar ? "Convite aceito" : "Convite recusado",
  );
  expect(state.assign).not.toHaveBeenCalled();
});

it("coordenação supervisiona sem aceitar pelo destinatário", async () => {
  state.self = "coordinator";
  state.roles = ["pastor"];
  await render();
  expect(container.textContent).toContain("Aguardando aceite");
  expect(button("Aceitar fonovisita")).toBeUndefined();
  expect(button("Recusar convite")).toBeUndefined();
});

it.each([
  { status: "expirada" as const, expected: "O prazo de aceite expirou" },
  { status: "obsoleta" as const, expected: "obsoleto" },
  { status: "substituida" as const, expected: "substituído" },
  { status: "recusada" as const, expected: "Convite recusado" },
])(
  "resposta terminal %s após clique em aceitar nunca afirma promoção",
  async ({ status, expected }) => {
    state.answer.mockResolvedValue({ ...track.convite, status });
    await render();
    await act(async () => {
      button("Aceitar fonovisita")!.click();
    });
    const statusText = container.querySelector('[role="status"]')?.textContent ?? "";
    expect(statusText.toLowerCase()).toContain(expected.toLowerCase());
    expect(statusText).not.toContain("Convite aceito");
    expect(statusText).not.toContain("Você é o responsável efetivo");
  },
);

it("convite listado como obsoleta não oferece botões de aceite/recusa", async () => {
  state.fetch.mockResolvedValue({
    available: true,
    items: [{ ...track, convite: { ...track.convite!, status: "obsoleta" } }],
    nextCursor: null,
  });
  await render();
  expect(container.textContent).toContain("Obsoleto");
  expect(button("Aceitar fonovisita")).toBeUndefined();
  expect(button("Recusar convite")).toBeUndefined();
});

it("404 da coleção nova exibe indisponibilidade em role=status sem lista falsa nem escrita", async () => {
  state.self = "coordinator";
  state.roles = ["pastor"];
  upsertConsolidation({
    consolidacaoId: "preserved-track",
    pessoaId: "preserved-person",
    responsavelId: "old",
    prazoConexao: null,
    vinculo: "celula",
    confirmedStages: ["aceitou_jesus"],
    concluida: false,
  });
  state.fetch.mockResolvedValue({ available: false });
  const base = { email: "", status: "ativo", pessoaId: "synthetic-person", papeis: [] };
  await render([{ ...base, usuarioId: "capable", nome: "Apto", tiposFila: ["fonovisita"] }]);

  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector('[role="status"]')?.textContent).toContain(
    "Aceite de fonovisita ainda não disponível",
  );
  expect(container.textContent).not.toContain("Nenhuma consolidação disponível para aceite");
  expect(container.querySelector("select")).toBeNull();
  expect(button("Registrar convite")).toBeUndefined();
  expect(button("Aceitar fonovisita")).toBeUndefined();
  expect(button("Recusar convite")).toBeUndefined();
  expect(button("Carregar mais convites")).toBeUndefined();
  expect(state.assign).not.toHaveBeenCalled();
  expect(state.invite).not.toHaveBeenCalled();
  expect(state.answer).not.toHaveBeenCalled();
  expect(getConsolidation("preserved-person")?.consolidacaoId).toBe("preserved-track");
});

it.each([403, 500])("HTTP %s na leitura aparece como role=alert sem mascarar como indisponível", async (status) => {
  state.fetch.mockRejectedValue(new ApiError(status, `Erro sintético ${status}`));
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(`Erro sintético ${status}`);
  expect(container.textContent).not.toContain("Aceite de fonovisita ainda não disponível");
});

it("404 de ação específica ao convidar ou responder permanece como role=alert", async () => {
  state.answer.mockRejectedValue(new ApiError(404, "Convite não encontrado."));
  await render();
  await act(async () => {
    button("Aceitar fonovisita")!.click();
  });
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Convite não encontrado.");
  expect(container.textContent).not.toContain("Aceite de fonovisita ainda não disponível");
});

it("falha mantém o convite e oferece nova leitura", async () => {
  state.answer.mockRejectedValue(new Error("synthetic failure"));
  await render();
  await act(async () => {
    button("Aceitar fonovisita")!.click();
  });
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  expect(button("Atualizar convites")?.disabled).toBe(false);
  expect(container.textContent).toContain("Aguardando aceite");
});

it("cursor do servidor alcança convite válido após página expirada vazia", async () => {
  state.fetch
    .mockResolvedValueOnce({ available: true, items: [], nextCursor: "stable-cursor" })
    .mockResolvedValueOnce({ available: true, items: [track], nextCursor: null });
  await render();
  expect(container.textContent).toContain("Há mais registros");
  await act(async () => {
    button("Carregar mais convites")!.click();
  });
  expect(state.fetch).toHaveBeenLastCalledWith("synthetic-token", "stable-cursor");
  expect(button("Aceitar fonovisita")).toBeDefined();
});

it("convite usa inviteConsolidador (nunca assignConsolidador) e exige candidato capaz de toda a trilha", async () => {
  state.self = "coordinator";
  state.roles = ["pastor"];
  state.fetch.mockResolvedValue({
    available: true,
    items: [{ ...track, tiposNecessarios: ["fonovisita", "conectar_celula"] }],
    nextCursor: null,
  });
  state.invite.mockResolvedValue({
    ...track.convite,
    id: "invite-new",
    responsavelId: "capable",
    status: "atribuida",
  });
  const base = { email: "", status: "ativo", pessoaId: "synthetic-person", papeis: [] };
  await render([
    { ...base, usuarioId: "cell-leader", nome: "Só fonovisita", tiposFila: ["fonovisita"] },
    {
      ...base,
      usuarioId: "capable",
      nome: "Apto para toda a trilha",
      tiposFila: ["fonovisita", "conectar_celula"],
    },
  ]);
  const options = Array.from(container.querySelectorAll("option")).map((option) => option.textContent);
  expect(options).not.toContain("Só fonovisita");
  expect(options).toContain("Apto para toda a trilha");
  expect(button("Registrar convite")?.disabled).toBe(true);
  await act(async () => {
    const select = container.querySelector("select")!;
    select.value = "capable";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(button("Registrar convite")?.disabled).toBe(false);
  await act(async () => {
    button("Registrar convite")!.click();
  });
  expect(state.invite).toHaveBeenCalledWith("synthetic-token", "track", "capable");
  expect(state.assign).not.toHaveBeenCalled();
  expect(container.querySelector('[role="status"]')?.textContent).toContain(
    "Convite registrado por 24 horas",
  );
});

it("lista de convite deixa de fora quem já é o responsável, que o servidor sempre recusa", async () => {
  state.self = "coordinator";
  state.roles = ["pastor"];
  const base = { email: "", status: "ativo", pessoaId: "synthetic-person", papeis: [], tiposFila: ["fonovisita"] };
  await render([
    { ...base, usuarioId: "old", nome: "Responsável fictício" },
    { ...base, usuarioId: "other", nome: "Outra pessoa fictícia" },
  ]);
  const options = Array.from(container.querySelectorAll("option")).map((option) => option.textContent);
  expect(options).toEqual(["Selecione uma pessoa da equipe", "Outra pessoa fictícia"]);
});

it("aviso de convite registrado some ao atualizar, depois que o convite foi aceito", async () => {
  state.self = "coordinator";
  state.roles = ["pastor"];
  state.invite.mockResolvedValue(track.convite);
  await render([{ email: "", status: "ativo", pessoaId: "synthetic-person", papeis: [], tiposFila: ["fonovisita"], usuarioId: "candidate", nome: "Convidada fictícia" }]);
  await act(async () => {
    const select = container.querySelector("select")!;
    select.value = "candidate";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {
    button("Registrar convite")!.click();
  });
  expect(container.querySelector('[role="status"]')?.textContent).toContain("Convite registrado por 24 horas");

  state.fetch.mockResolvedValue({
    available: true,
    items: [{ ...track, responsavelId: "candidate", convite: { ...track.convite!, status: "aceita" } }],
    nextCursor: null,
  });
  await act(async () => {
    button("Atualizar convites")!.click();
  });
  expect(container.textContent).toContain("Aceito · Candidato: Convidada fictícia");
  expect(container.querySelector('[role="status"]')).toBeNull();
});

it("recupera de 404 para 200 ao atualizar e volta a 404 sem apagar consolidacao-store", async () => {
  state.fetch
    .mockResolvedValueOnce({ available: false })
    .mockResolvedValueOnce({ available: true, items: [track], nextCursor: null })
    .mockResolvedValueOnce({ available: false });
  await render();
  expect(container.querySelector('[role="status"]')?.textContent).toContain(
    "Aceite de fonovisita ainda não disponível",
  );

  await act(async () => {
    button("Atualizar convites")!.click();
  });
  expect(container.textContent).toContain("Pessoa fictícia");
  expect(getConsolidation("person")?.consolidacaoId).toBe("track");

  await act(async () => {
    button("Atualizar convites")!.click();
  });
  expect(container.querySelector('[role="status"]')?.textContent).toContain(
    "Aceite de fonovisita ainda não disponível",
  );
  expect(container.textContent).not.toContain("Pessoa fictícia");
  expect(getConsolidation("person")?.consolidacaoId).toBe("track");
});
