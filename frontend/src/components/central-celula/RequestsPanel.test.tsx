// @vitest-environment jsdom
/** Pedidos na Central: a lista e a decisão falam em nomes e palavras, nunca em códigos. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CellRequest } from "@/lib/cell-requests-api";

const mocks = vi.hoisted(() => ({
  fila: {} as Record<string, unknown[]>,
  list: vi.fn(),
  approve: vi.fn(),
  reject: vi.fn(),
  adjust: vi.fn(),
}));
vi.mock("@/lib/cell-requests-api", () => ({
  listRequests: mocks.list,
  approveRequest: mocks.approve,
  rejectRequest: mocks.reject,
  requestAdjustment: mocks.adjust,
}));

import { RequestsPanel } from "./RequestsPanel";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const id = (n: number) => `33333333-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** Id, chave técnica ou nome de campo que tenha escapado para a tela. */
const CODIGO = /[0-9a-f]{8}-[0-9a-f]{4}-|[a-z]_[a-z]|chave-interna/;

let container: HTMLDivElement;
let root: Root;

const pedido = (over: Partial<CellRequest> = {}): CellRequest => ({
  id: "s1",
  celula_id: id(90),
  celula_nome: "Célula Modelo",
  solicitante_id: id(2),
  solicitante_nome: "Lucas Modelo",
  pessoa_id: null,
  tipo: "alterar_anfitriao",
  status: "aguardando",
  payload_proposto: { anfitriao_id: id(4) },
  payload_atual: null,
  nomes_citados: { [id(4)]: "Marta Membro" },
  motivo: null,
  observacao_central: null,
  decidido_por: null,
  decidido_em: null,
  created_at: "2026-12-20T18:00:00",
  updated_at: null,
  ...over,
});

async function abrir(aguardando: CellRequest[], ajuste_solicitado: CellRequest[] = []) {
  mocks.fila = { aguardando, ajuste_solicitado };
  await act(async () => root.render(<RequestsPanel token="fake" onToast={vi.fn()} />));
}
const linha = (indice = 0) => container.querySelectorAll<HTMLButtonElement>(".req-row")[indice]!;
/** Pares rótulo → valor do detalhe aberto. */
const detalhe = () =>
  Object.fromEntries(
    [...container.querySelectorAll(".payload-view dt")].map((dt) => [
      dt.textContent,
      [...dt.parentElement!.querySelectorAll("dd")].map((dd) => dd.textContent),
    ]),
  );

beforeEach(() => {
  for (const mock of [mocks.list, mocks.approve, mocks.reject, mocks.adjust]) mock.mockReset();
  mocks.list.mockImplementation(async (_token: string, status: string) => ({ items: mocks.fila[status] ?? [] }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("lista", () => {
  it("diz a célula, quem pediu e a pessoa citada", async () => {
    await abrir([pedido()]);

    const texto = linha().textContent!;
    expect(texto).toContain("Alterar anfitrião · Célula Modelo");
    expect(texto).toContain("Pedido por Lucas Modelo");
    expect(texto).toContain("Pessoas citadas: Marta Membro");
    expect(texto).toContain("20 de dezembro de 2026");
    expect(texto).not.toMatch(CODIGO);
  });

  it("na multiplicação, mostra três pessoas e conta as outras", async () => {
    await abrir([
      pedido({
        tipo: "multiplicacao",
        nomes_citados: Object.fromEntries(
          ["Paula Teste", "Marta Membro", "Otavio Anfitriao", "Bento Contato", "Vera Visitante"].map((nome, i) => [id(i), nome]),
        ),
      }),
    ]);

    expect(linha().textContent).toContain("Pessoas citadas: Paula Teste, Marta Membro, Otavio Anfitriao e mais 2");
  });

  it("com o servidor antigo, que não manda os nomes, mostra só o que sabe", async () => {
    await abrir([pedido({ celula_nome: undefined, solicitante_nome: undefined, nomes_citados: undefined })]);

    expect(linha().querySelector(".nm")?.textContent).toBe("Alterar anfitrião");
    expect(linha().textContent).not.toMatch(/Pedido por|Pessoas citadas|undefined|null/);
  });
});

describe("lista que não carrega", () => {
  const ERRO = "Não foi possível carregar as solicitações.";
  const VAZIO = "Nenhuma solicitação aguardando.";
  const clicar = (nome: string) =>
    act(async () => [...container.querySelectorAll("button")].find((botao) => botao.textContent === nome)!.click());

  it("mostra só o erro; o vazio espera a lista carregar de verdade", async () => {
    mocks.list.mockRejectedValueOnce(new Error("sem rede"));
    await abrir([]);
    expect(container.textContent).toContain(ERRO);
    expect(container.textContent).not.toContain(VAZIO);

    await clicar("Tentar novamente");
    expect(container.textContent).not.toContain(ERRO);
    expect(container.textContent).toContain(VAZIO);
  });

  it("a recarga que falha depois de decidir também não diz que a fila acabou", async () => {
    mocks.approve.mockResolvedValue(pedido({ status: "aprovada" }));
    await abrir([pedido()]);
    await act(async () => linha().click());
    mocks.list.mockRejectedValue(new Error("sem rede"));
    await clicar("Aprovar");

    expect(container.querySelectorAll(".req-row")).toHaveLength(0);
    expect(container.textContent).toContain(ERRO);
    expect(container.textContent).not.toContain(VAZIO);
  });
});

describe("decisão", () => {
  it("abre com a célula, quem pediu e a proposta em palavras", async () => {
    await abrir([pedido({ payload_atual: { anfitriao_id: id(5) }, nomes_citados: { [id(4)]: "Marta Membro", [id(5)]: "Otavio Anfitriao" } })]);
    await act(async () => linha().click());

    expect(detalhe()).toEqual({
      "Célula": ["Célula Modelo"],
      "Quem pediu": ["Lucas Modelo"],
      "Anfitrião": ["Antes: Otavio Anfitriao", "Depois: Marta Membro"],
    });
    expect(container.textContent).not.toMatch(CODIGO);
  });

  it("sem os nomes, avisa em palavras e não mostra código", async () => {
    await abrir([
      pedido({
        tipo: "multiplicacao",
        celula_nome: undefined,
        solicitante_nome: undefined,
        nomes_citados: undefined,
        payload_proposto: {
          idempotency_key: "chave-interna",
          nome_nova_celula: "Célula Filha",
          novo_lider_id: id(3),
          membros_transferidos_ids: [id(3), id(4)],
          dia_reuniao: null,
        },
      }),
    ]);
    await act(async () => linha().click());

    expect(detalhe()).toEqual({
      "Nome da nova célula": ["Célula Filha"],
      "Novo líder": ["Nome não disponível"],
      "Membros que vão para a nova célula": ["2 pessoas sem nome disponível"],
    });
    expect(container.textContent).not.toMatch(CODIGO);
  });

  it.each(["nomear_lider", "abrir_celula"])("%s sem os nomes também não mostra código", async (tipo) => {
    await abrir([
      pedido({
        tipo,
        versao_proposta: 1,
        celula_nome: null,
        candidato_id: id(7),
        candidato_nome: null,
        payload_proposto: { novo_lider_id: id(7) },
      }),
    ]);
    await act(async () => linha().click());

    expect(container.textContent).not.toMatch(CODIGO);
  });
});

describe("devolvidos para ajuste", () => {
  const devolvido = pedido({ id: "s2", status: "ajuste_solicitado", observacao_central: "Confirme com a Marta." });
  const grupos = () =>
    [...container.querySelectorAll('[aria-label="Fila de solicitações"] .panel-title')].map((titulo) => titulo.textContent);
  const decisao = () => container.querySelector('[aria-label="Decisão da solicitação"]')!;
  const botao = (nome: string) =>
    [...decisao().querySelectorAll("button")].find((b) => b.textContent === nome) as HTMLButtonElement;

  it("aparecem num grupo próprio, separados dos que aguardam", async () => {
    await abrir([pedido()], [devolvido]);

    expect(grupos()).toEqual([expect.stringMatching(/Aguardando· 1$/), expect.stringMatching(/Devolvidos para ajuste· 1$/)]);
    expect(linha(0).textContent).toContain("Aguardando");
    expect(linha(1).textContent).toContain("Ajuste solicitado");
    expect(linha(1).textContent).toContain("Pedido por Lucas Modelo");
  });

  it("sem devolvidos, a fila fica como sempre foi", async () => {
    await abrir([pedido()]);

    expect(grupos()).toEqual([expect.stringMatching(/Aguardando· 1$/)]);
  });

  it("a Central pode rejeitar por ali, e só rejeitar", async () => {
    mocks.reject.mockResolvedValue({ ...devolvido, status: "rejeitada" });
    await abrir([], [devolvido]);
    expect(container.textContent).toContain("Nenhuma solicitação aguardando.");
    await act(async () => linha().click());

    expect(botao("Aprovar")).toBeUndefined();
    expect(botao("Pedir ajuste")).toBeUndefined();
    expect(decisao().textContent).toContain("Confirme com a Marta.");
    expect(decisao().textContent).toContain("se a célula trocou de líder, rejeite para liberar um pedido novo");

    await act(async () => botao("Rejeitar").click());
    const campo = decisao().querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(campo, "A célula trocou de líder.");
      campo.dispatchEvent(new Event("input", { bubbles: true }));
    });
    mocks.fila = {};
    await act(async () => botao("Confirmar rejeição").click());

    expect(mocks.reject).toHaveBeenCalledWith("fake", "s2", "A célula trocou de líder.", null);
    expect(container.querySelectorAll(".req-row")).toHaveLength(0);
    expect(grupos()).toEqual([expect.stringMatching(/Aguardando$/)]);
  });
});
