// @vitest-environment jsdom
/** Pedido devolvido pela Central: o Reenviar abre o formulário com o que foi pedido, para corrigir. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/dashboard-api";

const mocks = vi.hoisted(() => ({
  list: vi.fn(), cancel: vi.fn(), resubmit: vi.fn(), create: vi.fn(), members: vi.fn(), contacts: vi.fn(), toast: vi.fn(), team: vi.fn(),
  leadership: vi.fn(), escondidas: new Set<string>(), papeis: [] as string[],
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { appUserId: "eu", roles: mocks.papeis } }) }));
vi.mock("@/lib/dashboard-api", async (original) => ({ ...(await original<object>()), fetchTeamLookup: mocks.team, authedFetch: mocks.leadership }));
vi.mock("@/lib/hidden-features", () => ({ isHidden: (parte: string) => mocks.escondidas.has(parte) }));
vi.mock("@/lib/cell-requests-api", () => ({
  listRequests: mocks.list, cancelRequest: mocks.cancel, resubmitRequest: mocks.resubmit, createRequest: mocks.create,
  CellRequestConflictError: class extends Error {},
}));
vi.mock("@/lib/cells-api", () => ({ getCellMembers: mocks.members }));
vi.mock("@/lib/contacts-api", () => ({ fetchContacts: mocks.contacts }));
vi.mock("../enviar/AberturaForm", () => ({ AberturaForm: () => <p>Formulário de abertura</p> }));
vi.mock("../enviar/NomeacaoForm", () => ({ NomeacaoForm: () => <p>Formulário de nomeação</p> }));

import { MyRequestsList } from "./MyRequestsList";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;

const pedido = (tipo: string, over: Record<string, unknown> = {}) => ({
  id: tipo, celula_id: "c1", solicitante_id: null, tipo, status: "ajuste_solicitado",
  payload_proposto: {}, motivo: null, observacao_central: "Reveja o pedido.", created_at: null, ...over,
});

async function abrir(...items: ReturnType<typeof pedido>[]) {
  mocks.list.mockResolvedValue({ items });
  await act(async () => root.render(<MyRequestsList token="fake" reloadToken={0} onToast={mocks.toast} />));
}
/** Botões de cada pedido, pelo nome do pedido. */
const acoes = () => Object.fromEntries([...container.querySelectorAll('[aria-label="Minhas solicitações"] .req-item')].map((item) => [
  item.querySelector(".req-type")!.textContent!,
  [...item.querySelectorAll("button")].map((botao) => botao.textContent),
]));
const janela = () => container.querySelector<HTMLElement>('[role="dialog"]');
async function clicar(nome: string, dentro: ParentNode = janela() ?? container) {
  const botao = [...dentro.querySelectorAll("button")].find((item) => item.textContent === nome)!;
  await act(async () => botao.click());
}
/** Campo da janela pelo nome que a pessoa lê. */
function campo(rotulo: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null {
  const label = [...janela()!.querySelectorAll("label")].find((item) => item.textContent === rotulo);
  return label ? janela()!.querySelector(`[id="${label.htmlFor}"]`) : null;
}
async function preencher(rotulo: string, valor: string) {
  const alvo = campo(rotulo)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(alvo), "value")!.set!.call(alvo, valor);
    alvo.dispatchEvent(new Event(alvo.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}
const opcoes = (rotulo: string) => [...(campo(rotulo) as HTMLSelectElement).options].map((opcao) => opcao.textContent);
/** Quem aparece na lista de transferidos e se está marcado. */
const membros = () =>
  Object.fromEntries([...janela()!.querySelectorAll(".check-row")].map((linha) => [linha.textContent!, linha.querySelector("input")!.checked]));
const caixa = (nome: string) =>
  [...janela()!.querySelectorAll(".check-row")].find((linha) => linha.textContent === nome)!.querySelector("input")!;

beforeEach(() => {
  mocks.escondidas.clear();
  mocks.papeis = ["lider_celula"];
  for (const mock of [mocks.list, mocks.cancel, mocks.resubmit, mocks.create, mocks.members, mocks.contacts, mocks.toast, mocks.team]) mock.mockReset();
  mocks.leadership.mockReset().mockImplementation(async () => new Response(null, { status: 404 }));
  mocks.contacts.mockResolvedValue({ items: [] });
  mocks.resubmit.mockResolvedValue({});
  mocks.cancel.mockResolvedValue({});
  mocks.members.mockResolvedValue({
    members: [
      { pessoa_id: "paula", nome: "Paula Teste", ativo: true },
      { pessoa_id: "marta", nome: "Marta Membro", ativo: true },
      { pessoa_id: "otavio", nome: "Otavio Anfitriao", ativo: true },
      { pessoa_id: "bento", nome: "Bento Contato", ativo: false },
    ],
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("a lista diz o que foi pedido", () => {
  const textos = () => [...container.querySelectorAll(".req-item")].map((item) => item.textContent);

  it("em palavras, com \"Nome não disponível\" no lugar de quem o líder não vê, e nunca o código", async () => {
    await abrir(
      pedido("alterar_horario", { payload_proposto: { horario: "20:15" }, nomes_citados: {} }),
      pedido("multiplicacao", {
        payload_proposto: { idempotency_key: "chave-1", nome_nova_celula: "Célula Nova", novo_lider_id: "clara", membros_transferidos_ids: ["paula", "sumiu"], descendencia: null },
        nomes_citados: { paula: "Paula Teste" },
      }),
      pedido("alterar_auxiliar", { payload_proposto: { auxiliar_id: "sumiu" }, nomes_citados: {} }),
    );
    const [horario, multiplicacao, auxiliar] = textos();
    expect(horario).toContain("Horário: 20:15");
    expect(multiplicacao).toContain(
      "Nome da nova célula: Célula Nova · Novo líder: Nome não disponível · Membros que vão para a nova célula: Paula Teste, 1 pessoa sem nome disponível",
    );
    expect(auxiliar).toContain("Auxiliar: Nome não disponível");
    expect(textos().join()).not.toMatch(/clara|sumiu|chave-1|_/);
  });

  it("com o servidor que ainda não manda os nomes, fica como era", async () => {
    await abrir(pedido("alterar_auxiliar", { payload_proposto: { auxiliar_id: "paula" } }));
    expect(textos()).toEqual(["Alterar auxiliarAjuste solicitadoReveja o pedido.ReenviarCancelar"]);
  });
});

describe("quem tem Reenviar", () => {
  it("some junto com o formulário escondido, e nos pedidos de membro, que o servidor não deixa refazer", async () => {
    mocks.escondidas.add("pedidoNomearLider").add("pedidoAbrirCelula");
    await abrir(...["nomear_lider", "abrir_celula", "multiplicacao", "alterar_dia", "transferir_membro", "remover_membro"].map((tipo) => pedido(tipo)));
    expect(acoes()).toEqual({
      "Nomeação de líder": ["Cancelar"],
      "Abertura de célula": ["Cancelar"],
      "Multiplicação": ["Reenviar", "Cancelar"],
      "Alterar dia": ["Reenviar", "Cancelar"],
      "Transferir membro": ["Cancelar"],
      "Remover membro": ["Cancelar"],
    });
  });

  it("devolvidos, nomeação e abertura abrem o formulário de cada uma", async () => {
    await abrir(pedido("nomear_lider"), pedido("abrir_celula"));
    await clicar("Reenviar", container.querySelectorAll(".req-item")[0]);
    expect(container.textContent).toContain("Formulário de nomeação");
    await clicar("Reenviar", container.querySelectorAll(".req-item")[1]);
    expect(container.textContent).toContain("Formulário de abertura");
    expect(mocks.resubmit).not.toHaveBeenCalled();
  });
});

describe("de quem é o pedido", () => {
  const daIgreja = () => [
    pedido("alterar_dia", { solicitante_id: "pessoa-minha" }),
    pedido("alterar_endereco", { solicitante_id: "pessoa-minha", status: "aguardando" }),
    pedido("alterar_horario", { solicitante_id: "outra-pessoa" }),
    pedido("multiplicacao", { solicitante_id: "outra-pessoa", status: "aguardando" }),
    pedido("alterar_auxiliar", { solicitante_id: null }),
  ];
  const equipe = (pessoaId: string | null) => ({
    items: [{ usuarioId: "outra-conta", pessoaId: "outra-pessoa" }, { usuarioId: "eu", pessoaId }],
  });

  it.each(["pastor", "admin"])("%s recebe os da igreja toda e só refaz ou cancela o que pediu", async (papel) => {
    mocks.papeis = [papel, "lider_celula"];
    mocks.team.mockResolvedValue(equipe("pessoa-minha"));
    await abrir(...daIgreja());
    expect(acoes()).toEqual({
      "Alterar dia": ["Reenviar", "Cancelar"],
      "Alterar endereço": ["Cancelar"],
      "Alterar horário": [],
      "Multiplicação": [],
      "Alterar auxiliar": [],
    });
  });

  it("conta sem pessoa ligada não mexe em nenhum, nem no que está sem autor", async () => {
    mocks.papeis = ["admin"];
    mocks.team.mockResolvedValue(equipe(null));
    await abrir(...daIgreja());
    expect(Object.values(acoes()).flat()).toEqual([]);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("o líder recebe só os dele: os botões continuam, sem nenhuma consulta a mais", async () => {
    await abrir(pedido("alterar_dia"), pedido("alterar_endereco", { status: "aguardando" }));
    expect(acoes()).toEqual({ "Alterar dia": ["Reenviar", "Cancelar"], "Alterar endereço": ["Cancelar"] });
    expect(mocks.team).not.toHaveBeenCalled();
  });

  it("sem conseguir saber quais são os seus, mostra a lista sem os botões, avisa e deixa tentar de novo", async () => {
    mocks.papeis = ["pastor"];
    mocks.team.mockRejectedValueOnce(new ApiError(500, "Não foi possível carregar a equipe.")).mockResolvedValue(equipe("pessoa-minha"));
    await abrir(...daIgreja());
    expect(Object.keys(acoes())).toHaveLength(5);
    expect(Object.values(acoes()).flat()).toEqual([]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Não foi possível conferir quais solicitações são suas.");
    await clicar("Tentar novamente");
    expect(acoes()["Alterar dia"]).toEqual(["Reenviar", "Cancelar"]);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("mostra a célula e quem pediu quando a lista do pastor tem pedidos de mais de uma pessoa ou célula", async () => {
    mocks.papeis = ["pastor"];
    mocks.team.mockResolvedValue(equipe("pessoa-minha"));
    await abrir(
      pedido("alterar_dia", {
        celula_id: "c1",
        solicitante_id: "pessoa-minha",
        celula_nome: "Célula Vida",
        solicitante_nome: "Pastor Daniel",
      }),
      pedido("alterar_horario", {
        celula_id: "c2",
        solicitante_id: "outra-pessoa",
        celula_nome: "Célula Esperança",
        solicitante_nome: "Líder Lucas",
      }),
    );

    const origens = [...container.querySelectorAll(".req-origin")].map((el) => el.textContent);
    expect(origens).toEqual([
      "Célula Vida · Pedido por Pastor Daniel",
      "Célula Esperança · Pedido por Líder Lucas",
    ]);
  });

  it("mostra só o nome disponível quando apenas célula ou solicitante vem preenchido", async () => {
    mocks.papeis = ["admin"];
    mocks.team.mockResolvedValue(equipe("pessoa-minha"));
    await abrir(
      pedido("alterar_dia", {
        celula_id: "c1",
        solicitante_id: "pessoa-minha",
        celula_nome: "Célula Vida",
        solicitante_nome: null,
      }),
      pedido("alterar_horario", {
        celula_id: "c2",
        solicitante_id: "outra-pessoa",
        celula_nome: null,
        solicitante_nome: "Líder Lucas",
      }),
    );

    const origens = [...container.querySelectorAll(".req-origin")].map((el) => el.textContent);
    expect(origens).toEqual(["Célula Vida", "Pedido por Líder Lucas"]);
  });

  it("mostra célula e quem pediu quando o pastor vê um único pedido que é de outra pessoa", async () => {
    mocks.papeis = ["pastor"];
    mocks.team.mockResolvedValue(equipe("pessoa-minha"));
    await abrir(
      pedido("alterar_horario", {
        celula_id: "c2",
        solicitante_id: "outra-pessoa",
        celula_nome: "Célula Esperança",
        solicitante_nome: "Líder Lucas",
      }),
    );

    const origens = [...container.querySelectorAll(".req-origin")].map((el) => el.textContent);
    expect(origens).toEqual(["Célula Esperança · Pedido por Líder Lucas"]);
  });

  it("para o líder que só vê os próprios pedidos da mesma célula, não polui com célula nem autor", async () => {
    mocks.papeis = ["lider_celula"];
    await abrir(
      pedido("alterar_dia", {
        celula_id: "c1",
        solicitante_id: "lider-1",
        celula_nome: "Célula Vida",
        solicitante_nome: "Líder Lucas",
      }),
      pedido("alterar_horario", {
        celula_id: "c1",
        solicitante_id: "lider-1",
        celula_nome: "Célula Vida",
        solicitante_nome: "Líder Lucas",
      }),
    );

    expect(container.querySelectorAll(".req-origin")).toHaveLength(0);
    expect(container.textContent).not.toContain("Pedido por");
    expect(container.textContent).not.toContain("Célula Vida");
  });
});

describe("refazer o pedido", () => {
  it.each([
    ["alterar_dia", "Ajustar solicitação: dia da reunião", "Novo dia da reunião", "dia_reuniao", "Quinta-feira", "Sábado"],
    ["alterar_horario", "Ajustar solicitação: horário", "Novo horário", "horario", "20:15", "20:30"],
    ["alterar_endereco", "Ajustar solicitação: endereço", "Novo endereço", "endereco", "Rua Inventada, 25", "Rua Inventada, 52"],
    ["alterar_anfitriao", "Ajustar solicitação: anfitrião", "Novo anfitrião", "anfitriao_id", "otavio", "marta"],
    ["alterar_auxiliar", "Ajustar solicitação: auxiliar", "Novo auxiliar", "auxiliar_id", "paula", "marta"],
  ])("%s: abre preenchido, com a observação à vista, e envia o que foi corrigido", async (tipo, titulo, rotulo, chave, antes, depois) => {
    await abrir(pedido(tipo, { payload_proposto: { [chave]: antes }, motivo: "Metade do grupo sai às 19h." }));
    await clicar("Reenviar");

    expect(mocks.resubmit).not.toHaveBeenCalled();
    expect(janela()!.querySelector("h2")!.textContent).toBe(titulo);
    expect(campo(rotulo)!.value).toBe(antes);
    expect(janela()!.textContent).toContain("Observação da Central: Reveja o pedido.");
    // O servidor não deixa trocar o motivo no reenvio: ele aparece, mas não como campo.
    expect(janela()!.textContent).toContain("Motivo enviado: Metade do grupo sai às 19h.");
    expect(campo("Motivo (opcional)")).toBeNull();

    await preencher(rotulo, depois);
    await clicar("Reenviar solicitação");

    expect(mocks.resubmit).toHaveBeenCalledExactlyOnceWith("fake", tipo, { [chave]: depois });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(janela()).toBeNull();
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith({ kind: "ok", text: "Solicitação reenviada." });
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it("multiplicação: volta preenchida e guarda o que o formulário não mostra", async () => {
    const payload_proposto = {
      idempotency_key: null, nome_nova_celula: "Célula Nova", novo_lider_id: "otavio",
      membros_transferidos_ids: ["paula", "otavio"], dia_reuniao: null, horario: "20:00", endereco: null,
      anfitriao_id: null, auxiliar_id: null, data_prevista: "2027-02-10", descendencia: "G12 Norte",
    };
    await abrir(pedido("multiplicacao", { payload_proposto }));
    await clicar("Reenviar");

    expect(janela()!.querySelector("h2")!.textContent).toBe("Ajustar multiplicação");
    expect(janela()!.textContent).toContain("Observação da Central: Reveja o pedido.");
    expect(campo("Nome da nova célula")!.value).toBe("Célula Nova");
    expect(campo("Novo líder")!.value).toBe("otavio");
    expect(campo("Descendência (opcional)")!.value).toBe("G12 Norte");
    expect(membros()).toEqual({ "Paula Teste": true, "Marta Membro": false, "Otavio Anfitriao (novo líder)": true });
    expect(janela()!.textContent).not.toContain("não está na sua célula");

    await preencher("Nome da nova célula", "Célula Esperança");
    await preencher("Novo líder", "marta");
    await preencher("Descendência (opcional)", "");
    await clicar("Reenviar solicitação");

    expect(mocks.resubmit).toHaveBeenCalledExactlyOnceWith("fake", "multiplicacao", {
      ...payload_proposto,
      nome_nova_celula: "Célula Esperança",
      novo_lider_id: "marta",
      membros_transferidos_ids: ["paula", "marta"],
      descendencia: null,
    });
    expect(janela()).toBeNull();
  });

  it("multiplicação: o líder pedido que não pode mais liderar precisa ser trocado", async () => {
    mocks.leadership.mockReset().mockImplementation(async () => new Response(null, { status: 404 }));
  mocks.contacts.mockResolvedValue({ items: [{ id: "otavio", aptoLider: true, liderDeCelula: true }, { id: "marta", aptoLider: true }] });
    await abrir(pedido("multiplicacao", {
      payload_proposto: { nome_nova_celula: "Célula Nova", novo_lider_id: "otavio", membros_transferidos_ids: ["otavio"] },
    }));
    await clicar("Reenviar");
    await clicar("Reenviar solicitação");
    expect(mocks.resubmit).not.toHaveBeenCalled();
    expect(janela()!.querySelector('[role="alert"]')!.textContent).toBe("Escolha outro líder. Otavio Anfitriao: já lidera célula ativa.");

    await preencher("Novo líder", "marta");
    await clicar("Reenviar solicitação");
    expect(mocks.resubmit).toHaveBeenCalledOnce();
  });

  it("alguém de fora da célula continua escolhido: a tela avisa, dá para trocar e, sem mexer, volta a mesma pessoa", async () => {
    await abrir(
      pedido("alterar_anfitriao", { payload_proposto: { anfitriao_id: "bento" }, nomes_citados: { bento: "Bento Contato" } }),
      pedido("alterar_auxiliar", { payload_proposto: { auxiliar_id: "sumiu" }, nomes_citados: {} }),
    );
    await clicar("Reenviar", container.querySelectorAll(".req-item")[0]);
    expect(campo("Novo anfitrião")!.value).toBe("bento");
    expect(opcoes("Novo anfitrião")).toEqual(["Selecione…", "Bento Contato (fora da célula)", "Paula Teste", "Marta Membro", "Otavio Anfitriao"]);
    expect(janela()!.textContent).toContain("Este pedido cita alguém que não está na sua célula.");
    await clicar("Reenviar solicitação");
    expect(mocks.resubmit).toHaveBeenLastCalledWith("fake", "alterar_anfitriao", { anfitriao_id: "bento" });

    await clicar("Reenviar", container.querySelectorAll(".req-item")[1]);
    expect(opcoes("Novo auxiliar")).toContain("Nome não disponível (fora da célula)");
    expect(janela()!.textContent).not.toContain("sumiu");
    await preencher("Novo auxiliar", "marta");
    await clicar("Reenviar solicitação");
    expect(mocks.resubmit).toHaveBeenLastCalledWith("fake", "alterar_auxiliar", { auxiliar_id: "marta" });
  });

  it("multiplicação: o novo líder de fora continua escolhido e não vai na lista de quem muda de célula", async () => {
    const payload_proposto = { nome_nova_celula: "Célula Nova", novo_lider_id: "clara", membros_transferidos_ids: ["paula"], descendencia: null };
    await abrir(pedido("multiplicacao", { payload_proposto, nomes_citados: { paula: "Paula Teste" } }));
    await clicar("Reenviar");

    expect(campo("Novo líder")!.value).toBe("clara");
    expect(opcoes("Novo líder")).toEqual(["Selecione…", "Nome não disponível (fora da célula)", "Paula Teste", "Marta Membro", "Otavio Anfitriao"]);
    expect(membros()).toEqual({ "Paula Teste": true, "Marta Membro": false, "Otavio Anfitriao": false });
    expect(janela()!.textContent).toContain("Este pedido cita alguém que não está na sua célula.");
    expect(janela()!.textContent).not.toContain("clara");

    // Sem mexer em nada, o pedido volta igual.
    await clicar("Reenviar solicitação");
    expect(mocks.resubmit).toHaveBeenCalledExactlyOnceWith("fake", "multiplicacao", payload_proposto);
  });

  it("multiplicação: quem saiu da célula continua marcado até o líder tirar", async () => {
    const payload_proposto = {
      nome_nova_celula: "Célula Nova", novo_lider_id: "bento", membros_transferidos_ids: ["paula", "sumiu", "bento"], descendencia: null,
    };
    await abrir(pedido("multiplicacao", { payload_proposto, nomes_citados: { paula: "Paula Teste", bento: "Bento Contato" } }));
    await clicar("Reenviar");
    // O líder pedido também saiu: segue escolhido, mas não pode ser transferido de uma célula em que não está.
    expect(membros()).toEqual({
      "Paula Teste": true, "Marta Membro": false, "Otavio Anfitriao": false, "Nome não disponível (fora da célula)": true,
    });
    await clicar("Reenviar solicitação");
    expect(mocks.resubmit).toHaveBeenLastCalledWith("fake", "multiplicacao", { ...payload_proposto, membros_transferidos_ids: ["paula", "sumiu"] });

    await clicar("Reenviar");
    await act(async () => caixa("Nome não disponível (fora da célula)").click());
    await preencher("Novo líder", "marta");
    await clicar("Reenviar solicitação");
    expect(mocks.resubmit).toHaveBeenLastCalledWith("fake", "multiplicacao", {
      ...payload_proposto, novo_lider_id: "marta", membros_transferidos_ids: ["paula", "marta"],
    });
  });

  it("a recusa do servidor aparece na janela e o que foi escrito continua lá", async () => {
    mocks.resubmit.mockRejectedValue(new ApiError(409, "A liderança ou a célula de origem mudou desde a solicitação"));
    await abrir(pedido("alterar_endereco", { payload_proposto: { endereco: "Rua Inventada, 25" } }));
    await clicar("Reenviar");
    await preencher("Novo endereço", "Rua Inventada, 52");
    await clicar("Reenviar solicitação");

    expect(janela()!.querySelector('[role="alert"]')!.textContent).toContain("A liderança ou a célula de origem mudou");
    expect(campo("Novo endereço")!.value).toBe("Rua Inventada, 52");
  });

  it("sem a lista de membros, avisa e não abre um formulário vazio", async () => {
    mocks.members.mockRejectedValue(new ApiError(404, "Célula não encontrada"));
    await abrir(pedido("alterar_auxiliar", { payload_proposto: { auxiliar_id: "paula" } }));
    await clicar("Reenviar");

    expect(janela()).toBeNull();
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith({ kind: "err", text: "Célula não encontrada" });
    expect(acoes()).toEqual({ "Alterar auxiliar": ["Reenviar", "Cancelar"] });
  });
});

const leadershipHistory = {
  items: [
    { id: "abertura", candidato: "Ana Fictícia", celula_id: null, celula_nome: null, nome: "Célula do Lago",
      bairro: "Bairro Fictício", cobertura: "Equipe Fictícia", situacao: "rejeitada", motivo_recusa: "Converse com a equipe.",
      criada_em: "2026-12-28T12:00:00Z", decidida_em: "2026-12-29T12:00:00Z" },
    { id: "nomeacao", candidato: "Beto Fictício", celula_id: "celula-existente", celula_nome: "Célula do Parque", nome: null,
      bairro: null, cobertura: null, situacao: "aprovada", motivo_recusa: null,
      criada_em: "2026-12-27T12:00:00Z", decidida_em: "2026-12-28T12:00:00Z" },
  ],
  page: 1, pageSize: 20, total: 21,
};

describe("histórico de liderança", () => {
  const history = () => container.querySelector('[aria-label="Meus pedidos de liderança"]');

  it("junta os dois tipos, lê a decisão e o motivo, e usa a paginação da rota", async () => {
    mocks.leadership.mockResolvedValueOnce(Response.json(leadershipHistory))
      .mockResolvedValueOnce(Response.json({ ...leadershipHistory, page: 2, items: leadershipHistory.items.slice(1) }));
    await abrir(pedido("alterar_dia"));
    expect(history()?.textContent).toContain("Abertura de célula");
    expect(history()?.textContent).toContain("Nomeação de líder");
    expect(history()?.textContent).toContain("Célula do Parque");
    expect(history()?.textContent).toContain("Aprovada");
    expect(history()?.textContent).toContain("Rejeitada");
    expect(history()?.textContent).toContain("Converse com a equipe.");
    expect(history()?.textContent).toContain("Decidido em");
    expect(history()?.textContent).not.toMatch(/Reenviar|Cancelar|celula-existente/);
    expect(acoes()["Alterar dia"]).toEqual(["Reenviar", "Cancelar"]);
    await clicar("Próxima página", history()!);
    expect(mocks.leadership.mock.calls.map(([, path]) => path)).toEqual([
      "/enviar/pedidos-lideranca/meus?page=1&pageSize=20", "/enviar/pedidos-lideranca/meus?page=2&pageSize=20",
    ]);
    expect(history()?.textContent).not.toContain("Célula do Lago");
  });

  it.each([404, 503])("segue só com a lista anterior quando /meus responde %s", async (status) => {
    mocks.leadership.mockResolvedValueOnce(new Response(null, { status }));
    await abrir(pedido("alterar_dia"));
    expect(mocks.leadership).toHaveBeenCalledTimes(1);
    expect(history()).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(acoes()["Alterar dia"]).toEqual(["Reenviar", "Cancelar"]);
  });

  it("com 500 o histórico some sem aviso, volta sozinho na leitura seguinte e a lista anterior continua", async () => {
    vi.useFakeTimers();
    try {
      mocks.leadership.mockResolvedValueOnce(new Response(null, { status: 500 }))
        .mockResolvedValueOnce(Response.json(leadershipHistory))
        .mockResolvedValueOnce(Response.json(leadershipHistory));
      await abrir(pedido("alterar_dia"));
      expect(history()).toBeNull();
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(acoes()["Alterar dia"]).toEqual(["Reenviar", "Cancelar"]);
      await act(async () => vi.advanceTimersByTimeAsync(15_000));
      expect(mocks.leadership).toHaveBeenCalledTimes(2);
      expect(history()?.textContent).toContain("Célula do Lago");
      expect(acoes()["Alterar dia"]).toEqual(["Reenviar", "Cancelar"]);
      // Atualizar histórico recarrega só o histórico.
      await clicar("Atualizar histórico", history()!);
      expect(mocks.leadership).toHaveBeenCalledTimes(3);
      expect(history()?.textContent).toContain("Célula do Lago");
      expect(mocks.list).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("com as chaves antigas escondidas, o histórico é consultado do mesmo jeito", async () => {
    mocks.escondidas.add("pedidoAbrirCelula").add("pedidoNomearLider");
    mocks.leadership.mockResolvedValueOnce(Response.json(leadershipHistory));
    await abrir(pedido("alterar_dia"));
    expect(mocks.leadership.mock.calls.map(([, path]) => path)).toEqual(["/enviar/pedidos-lideranca/meus?page=1&pageSize=20"]);
    expect(history()?.textContent).toContain("Célula do Lago");
    expect(history()?.textContent).toContain("Célula do Parque");
  });
});
