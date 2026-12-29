// @vitest-environment jsdom
/** Decidir na Central: vale só para o pedido que está na tela, e a recusa diz o motivo. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CellRequest } from "@/lib/cell-requests-api";
import { RequestDecisionPanel } from "./RequestDecisionPanel";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** Como o servidor escreve: com microssegundos, que uma data do navegador perderia. */
const NA_TELA = "2026-12-28T11:02:03.123456Z";
const DEPOIS = "2026-12-28T11:05:00.654321Z";
const REVISE = "Situação atualizada. Revise a solicitação antes de decidir novamente.";

const pedido = (over: Partial<CellRequest> = {}): CellRequest => ({
  id: "s1",
  celula_id: "c1",
  celula_nome: "Célula Modelo",
  solicitante_id: "p2",
  solicitante_nome: "Lucas Modelo",
  pessoa_id: null,
  tipo: "alterar_horario",
  status: "aguardando",
  payload_proposto: { horario: "19:30" },
  payload_atual: null,
  motivo: null,
  observacao_central: null,
  decidido_por: null,
  decidido_em: null,
  created_at: "2026-12-28T11:00:00Z",
  updated_at: NA_TELA,
  ...over,
});

const responder = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let container: HTMLDivElement;
let root: Root;
let decisoes: { rota: string; corpo: Record<string, unknown> }[];
/** Respostas do servidor de mentira: a da decisão e a da releitura do pedido. */
let decisao: () => Response;
let releitura: CellRequest;
const onDecided = vi.fn();
const onToast = vi.fn();

const botao = (nome: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === nome) as HTMLButtonElement;
const aviso = () => container.querySelector(".ds-banner-body")?.textContent;
const caixa = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
const abrir = (request: CellRequest, token = "fake") =>
  act(async () =>
    root.render(<RequestDecisionPanel token={token} request={request} onDecided={onDecided} onToast={onToast} />),
  );

async function escrever(texto: string) {
  const campo = container.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(campo, texto);
    campo.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Os três caminhos de decisão, do toque no botão até o envio. */
const CAMINHOS = [
  ["approve", async () => act(async () => botao("Aprovar").click())],
  [
    "reject",
    async () => {
      await act(async () => botao("Rejeitar").click());
      await escrever("Reveja com a célula.");
      await act(async () => botao("Confirmar rejeição").click());
    },
  ],
  [
    "request-adjustment",
    async () => {
      await act(async () => botao("Pedir ajuste").click());
      await escrever("Reveja com a célula.");
      await act(async () => botao("Enviar ajuste").click());
    },
  ],
] as const;

beforeEach(() => {
  decisoes = [];
  decisao = () => responder(pedido({ status: "aprovada" }));
  releitura = pedido();
  onDecided.mockReset();
  onToast.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== "POST") return responder({ ...releitura, eventos: [] });
      decisoes.push({ rota: String(url).split("/").pop()!, corpo: JSON.parse(String(init.body)) });
      return decisao();
    }),
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe.each(CAMINHOS)("%s", (rota, decidir) => {
  it("diz ao servidor qual versão do pedido está na tela, sem mexer no texto", async () => {
    await abrir(pedido());
    await decidir();

    expect(decisoes).toEqual([{ rota, corpo: expect.objectContaining({ expected_updated_at: NA_TELA }) }]);
    expect(onDecided).toHaveBeenCalledTimes(1);
  });

  it("sem versão no pedido, não manda o campo", async () => {
    await abrir(pedido({ updated_at: null }));
    await decidir();

    expect(decisoes).toHaveLength(1);
    expect(decisoes[0]!.corpo).not.toHaveProperty("expected_updated_at");
  });

  it("se o pedido mudou, não decide: mostra os dados novos e pede para revisar", async () => {
    decisao = () => responder({ detail: "A solicitação mudou. Recarregue os dados antes de decidir." }, 409);
    releitura = pedido({ payload_proposto: { horario: "20:15" }, updated_at: DEPOIS });
    await abrir(pedido());
    await decidir();

    expect(onDecided).not.toHaveBeenCalled();
    expect(container.textContent).toContain("20:15");
    expect(container.textContent).not.toContain("19:30");
    expect(aviso()).toBe(REVISE);

    // Quem revisou e decide de novo já fala do pedido novo.
    decisao = () => responder(pedido({ status: "aprovada" }));
    await act(async () => (botao("Aprovar") ?? botao("Confirmar rejeição") ?? botao("Enviar ajuste")).click());
    expect(decisoes[1]!.corpo).toMatchObject({ expected_updated_at: DEPOIS });
    expect(onDecided).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "liderId: pessoa já lidera uma célula ativa",
      "Quem vai liderar a célula nova já lidera outra. Toque em Pedir ajuste para o líder escolher outra pessoa.",
    ],
    [
      { error: "pessoa_arquivada", message: "Pessoa arquivada não pode receber novos vínculos ministeriais." },
      "Uma pessoa deste pedido está com a ficha arquivada. Toque em Pedir ajuste para o líder escolher outra pessoa.",
    ],
    ["regra_nova: a célula está em visita pastoral", "A célula está em visita pastoral"],
  ])("recusado sem o pedido mudar, mostra o motivo: %s", async (detail, naTela) => {
    decisao = () => responder({ detail }, 409);
    await abrir(pedido({ tipo: "multiplicacao" }));
    await decidir();

    expect(onDecided).not.toHaveBeenCalled();
    expect(aviso()).toBe(naTela);
    expect(container.textContent).not.toContain("Situação atualizada");
  });

  it("se o pedido mudou, o motivo da recusa não aparece: ele era do pedido antigo", async () => {
    decisao = () => responder({ detail: "liderId: pessoa já lidera uma célula ativa" }, 409);
    releitura = pedido({ payload_proposto: { horario: "20:15" }, updated_at: DEPOIS });
    await abrir(pedido());
    await decidir();

    expect(aviso()).toBe(REVISE);
  });
});

it("em pedido de membro, que o líder não refaz, a saída é rejeitar", async () => {
  const transferencia = pedido({ tipo: "transferir_membro", payload_proposto: { pessoa_id: "p1", celula_destino_id: "c2" } });
  releitura = transferencia;
  decisao = () => responder({ detail: { error: "pastor_nao_pode_ser_membro", message: "Pastor não pode ser membro de célula." } }, 409);
  await abrir(transferencia);
  await CAMINHOS[0][1]();

  expect(aviso()).toBe("Pastor não pode ser membro de célula. Rejeite este pedido.");
});

it("devolvido para ajuste, a recusa ao rejeitar também diz o motivo", async () => {
  const devolvido = pedido({ status: "ajuste_solicitado" });
  releitura = devolvido;
  decisao = () => responder({ detail: "Outra alteração estava em andamento. Tente de novo." }, 409);
  await abrir(devolvido);
  await CAMINHOS[1][1]();

  expect(aviso()).toBe("Outra alteração estava em andamento. Tente de novo.");
});

it("o motivo de uma recusa não reaparece na seguinte", async () => {
  decisao = () => responder({ detail: "liderId: pessoa já lidera uma célula ativa" }, 409);
  await abrir(pedido());
  await CAMINHOS[0][1]();
  expect(aviso()).toContain("já lidera outra");

  decisao = () => responder({ detail: "erro interno" }, 500);
  await CAMINHOS[0][1]();
  expect(aviso()).toBe(REVISE);
});

it("quando o pedido muda, a confirmação marcada volta desmarcada", async () => {
  const nomeacao = pedido({ tipo: "nomear_lider", versao_proposta: 1, payload_proposto: { novo_lider_id: "p9" } });
  decisao = () => responder({ detail: "A solicitação mudou. Recarregue os dados antes de decidir." }, 409);
  releitura = { ...nomeacao, versao_proposta: 2, updated_at: DEPOIS };
  await abrir(nomeacao);
  await act(async () => caixa().click());
  expect(caixa().checked).toBe(true);
  await act(async () => botao("Aprovar").click());

  expect(caixa().checked).toBe(false);
  expect(botao("Aprovar").disabled).toBe(true);
});

describe("Pedir ajuste só aparece quando o líder consegue corrigir e reenviar", () => {
  const ORIGEM = "A liderança ou a célula de origem mudou desde a solicitação";
  const ORIGEM_NA_TELA =
    "A célula trocou de líder ou foi desativada depois deste pedido. Rejeite este pedido. Um novo pedido exige uma célula ativa e deve ser feito pelo líder atual.";
  const botoes = () => [...container.querySelectorAll(".req-decide button")].map((b) => b.textContent);

  it.each(["transferir_membro", "remover_membro"])("%s: nunca aparece", async (tipo) => {
    await abrir(pedido({ tipo, payload_proposto: { pessoa_id: "p1" } }));
    expect(botoes()).toEqual(["Aprovar", "Rejeitar"]);
  });

  it("some quando a célula trocou de líder, e volta se o pedido mudar", async () => {
    decisao = () => responder({ detail: ORIGEM }, 409);
    await abrir(pedido());
    expect(botoes()).toEqual(["Aprovar", "Pedir ajuste", "Rejeitar"]);
    await CAMINHOS[0][1]();
    expect(aviso()).toBe(ORIGEM_NA_TELA);
    expect(botoes()).toEqual(["Aprovar", "Rejeitar"]);

    releitura = pedido({ payload_proposto: { horario: "20:15" }, updated_at: DEPOIS });
    await CAMINHOS[0][1]();
    expect(aviso()).toBe(REVISE);
    expect(botoes()).toEqual(["Aprovar", "Pedir ajuste", "Rejeitar"]);
  });

  it("uma segunda recusa na mesma versão não reabre o ajuste e a rejeição continua disponível", async () => {
    const multiplicacao = pedido({ tipo: "multiplicacao" });
    releitura = multiplicacao;
    decisao = () => responder({ detail: ORIGEM }, 409);
    await abrir(multiplicacao);
    await CAMINHOS[0][1]();
    expect(botao("Pedir ajuste")).toBeUndefined();

    decisao = () => responder({ detail: "liderId: pessoa já lidera uma célula ativa" }, 409);
    await CAMINHOS[0][1]();
    expect(aviso()).toContain("Quem vai liderar a célula nova já lidera outra.");
    expect(aviso()).not.toContain("Toque em Pedir ajuste");
    expect(botoes()).toEqual(["Aprovar", "Rejeitar"]);

    decisao = () => responder({ ...multiplicacao, status: "rejeitada", updated_at: DEPOIS });
    await CAMINHOS[1][1]();
    expect(decisoes.map(({ rota, corpo }) => [rota, corpo.expected_updated_at])).toEqual([
      ["approve", NA_TELA], ["approve", NA_TELA], ["reject", NA_TELA],
    ]);
    expect(onDecided).toHaveBeenCalledWith(expect.objectContaining({ status: "rejeitada" }));
  });

  it.each(["pedido", "contexto", "versão"] as const)("reavalia após mudança de %s na tela", async (mudanca) => {
    decisao = () => responder({ detail: ORIGEM }, 409);
    await abrir(pedido());
    await CAMINHOS[0][1]();
    expect(botao("Pedir ajuste")).toBeUndefined();

    const diferente = pedido({
      id: mudanca === "pedido" ? "s2" : "s1",
      updated_at: mudanca === "versão" ? DEPOIS : NA_TELA,
    });
    await abrir(diferente, mudanca === "contexto" ? "outro-token" : "fake");
    expect(aviso()).toBeUndefined();
    expect(botao("Pedir ajuste")).toBeDefined();
    decisao = () => responder({ ...diferente, status: "rejeitada" });
    await CAMINHOS[1][1]();
    expect(decisoes[1]!.corpo.expected_updated_at).toBe(diferente.updated_at);
    expect(onDecided).toHaveBeenCalledWith(expect.objectContaining({ id: diferente.id, status: "rejeitada" }));
  });

  it("ignora a releitura pendente de uma conta anterior", async () => {
    const servidor = globalThis.fetch;
    let continuar = () => {};
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") await new Promise<void>((resolve) => { continuar = resolve; });
      return servidor(url, init);
    }));
    decisao = () => responder({ detail: ORIGEM }, 409);
    await abrir(pedido());
    await CAMINHOS[0][1]();
    expect(aviso()).toBe("Conferindo a situação da solicitação…");

    await abrir(pedido(), "outra-conta");
    await act(async () => continuar());
    expect(aviso()).toBeUndefined();
    expect(botao("Pedir ajuste")).toBeDefined();
  });

  it.each([false, true])("explica ficha ausente sem sugerir ajuste bloqueado (%s)", async (bloqueado) => {
    releitura = pedido({ tipo: "multiplicacao" });
    await abrir(releitura);
    if (bloqueado) {
      decisao = () => responder({ detail: ORIGEM }, 409);
      await CAMINHOS[0][1]();
    }
    decisao = () => responder({ detail: "liderId: pessoa não encontrada nesta igreja" }, 422);
    await CAMINHOS[0][1]();

    const texto = "Não foi possível encontrar a ficha de quem vai liderar a nova célula.";
    expect(aviso()).toBe(bloqueado
      ? `${texto} Rejeite este pedido.`
      : `${texto} Toque em Pedir ajuste para o líder escolher outra pessoa.`);
    expect(Boolean(botao("Pedir ajuste"))).toBe(!bloqueado);
    expect(onDecided).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
  });

  it("ficha ausente de anfitrião não ganha o texto de ficha de líder", async () => {
    releitura = pedido({ tipo: "multiplicacao" });
    await abrir(releitura);
    decisao = () => responder({ detail: "anfitriao_id: pessoa não encontrada nesta igreja" }, 422);
    await CAMINHOS[0][1]();

    expect(aviso()).toBeUndefined();
    expect(onToast).toHaveBeenCalledWith({ kind: "err", text: "Pessoa não encontrada nesta igreja" });
  });

  it("quem estava escrevendo o ajuste volta para os botões", async () => {
    decisao = () => responder({ detail: ORIGEM }, 409);
    await abrir(pedido());
    await CAMINHOS[2][1]();
    expect(aviso()).toBe(ORIGEM_NA_TELA);
    expect(botoes()).toEqual(["Aprovar", "Rejeitar"]);
  });

  it("continua quando a recusa pede para escolher outra pessoa", async () => {
    decisao = () =>
      responder({ detail: { error: "pessoa_arquivada", message: "Pessoa arquivada não pode receber novos vínculos ministeriais." } }, 409);
    await abrir(pedido({ tipo: "multiplicacao" }));
    await CAMINHOS[0][1]();
    expect(aviso()).toContain("Toque em Pedir ajuste");
    expect(botoes()).toEqual(["Aprovar", "Pedir ajuste", "Rejeitar"]);
  });
});

describe("onde o aviso aparece", () => {
  const depoisDe = (antes: Element, depois: Element) =>
    Boolean(antes.compareDocumentPosition(depois) & Node.DOCUMENT_POSITION_FOLLOWING);
  const banner = () => container.querySelector(".ds-banner")!;

  it("depois da proposta e logo acima dos botões, com o foco nele", async () => {
    decisao = () => responder({ detail: "Outra alteração estava em andamento. Tente de novo." }, 409);
    let responderLeitura = () => {};
    const servidor = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") await new Promise<void>((resolve) => { responderLeitura = resolve; });
      return servidor(url, init);
    }));
    await abrir(pedido());
    botao("Aprovar").focus();
    await CAMINHOS[0][1]();
    expect(aviso()).toBe("Conferindo a situação da solicitação…");
    expect(botao("Aprovar")).toBeUndefined();
    await act(async () => responderLeitura());

    expect(aviso()).toBe("Outra alteração estava em andamento. Tente de novo.");
    expect(depoisDe(container.querySelector(".payload-view")!, banner())).toBe(true);
    expect(depoisDe(banner(), botao("Aprovar"))).toBe(true);
    // O botão tocado some durante a conferência: sem isto, o foco voltaria ao começo da página.
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.contains(banner())).toBe(true);
  });

  it("se a conferência falha, o botão de tentar de novo vem logo abaixo e resolve", async () => {
    let semRede = true;
    decisao = () => responder({ detail: "Outra alteração estava em andamento. Tente de novo." }, 409);
    const servidor = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST" && semRede) throw new TypeError("sem rede");
      return servidor(url, init);
    }));
    await abrir(pedido());
    await CAMINHOS[0][1]();

    expect(aviso()).toBe("Não foi possível confirmar a situação. Confira novamente antes de decidir.");
    expect(botao("Aprovar")).toBeUndefined();
    expect(depoisDe(banner(), botao("Conferir situação"))).toBe(true);
    expect(banner().contains(botao("Conferir situação"))).toBe(false);

    semRede = false;
    await act(async () => botao("Conferir situação").click());
    expect(aviso()).toBe("Outra alteração estava em andamento. Tente de novo.");
    expect(botao("Aprovar")).toBeDefined();
  });
});

it("aberto por Decidir, começa pelo alto do pedido", async () => {
  const rolagens: [Element, unknown][] = [];
  Element.prototype.scrollIntoView = function rolar(opcoes) {
    rolagens.push([this, opcoes]);
  };
  try {
    await act(async () =>
      root.render(
        <RequestDecisionPanel token="fake" request={pedido()} onDecided={onDecided} onToast={onToast} focusOnOpen />,
      ),
    );
    const detalhe = container.querySelector('[aria-label="Decisão da solicitação"]')!;
    expect(rolagens).toEqual([[detalhe, { block: "start" }]]);
    expect(document.activeElement).toBe(detalhe);
  } finally {
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  }
});
