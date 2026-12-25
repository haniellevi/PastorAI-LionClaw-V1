// @vitest-environment jsdom
/**
 * Quem cuida de cada pessoa: o responsável pela consolidação é uma conta da
 * equipe (usuarioId), não uma Pessoa. As telas mostram o nome dele, dizem quando
 * não há responsável e não afirmam o que ainda não foi lido do servidor.
 */
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AssignmentTrack } from "@/lib/consolidacao-api";
import type { Contact } from "@/lib/contacts-api";

const auth = vi.hoisted(() => ({
  token: "tok-sintetico",
  user: { appUserId: "conta-coordenacao", roles: ["pastor"] },
  expireSession: vi.fn(),
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => auth }));
const estado = vi.hoisted(() => ({ escondidas: new Set<string>() }));
vi.mock("@/lib/hidden-features", () => ({ isHidden: (parte: string) => estado.escondidas.has(parte) }));

const { ConsolidarScreen } = await import("./ConsolidarScreen");
const { ConsolIndividualScreen } = await import("./ConsolIndividualScreen");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const pessoa = (id: string, nome: string): Contact => ({
  id, nome, telefone: "5500000000000", email: null, genero: null, tipo: "contato",
  etapa: "consolidar", subetapa: null, acompanhamento: null, semInteresse: false,
  semInteresseMotivo: null, presencasCelula: 0, aceitouJesus: true, celulaId: null,
  liderId: null, aptoLider: false, liderDeCelula: false,
});
const trilha = (pessoaId: string, responsavelId: string | null): AssignmentTrack => ({
  id: `trilha-${pessoaId}`, pessoaId, pessoaNome: pessoaId, responsavelId, prazoConexao: null,
  etapasConfirmadas: [], tiposNecessarios: ["fonovisita"], convite: null,
});
const lista = <T,>(items: T[]) => ({ items, page: 1, pageSize: 50, total: items.length });

const pessoas = [
  pessoa("ana", "Ana Fictícia"), // tem responsável na equipe
  pessoa("bia", "Bia Fictícia"), // consolidação aberta sem responsável
  pessoa("caio", "Caio Fictício"), // o servidor não informou a consolidação
  pessoa("davi", "Davi Fictício"), // responsável fora da lista da equipe
];
/** Seis: o bloco da Universidade da Vida só mostrava as cinco primeiras. */
const concluidas = Array.from({ length: 6 }, (_, i): Contact => ({
  ...pessoa(`concluida-${i + 1}`, `Concluída Fictícia ${i + 1}`), acompanhamento: "consolidado",
}));
const rotas: Record<string, unknown> = {
  "/consolidacao/convites": {
    items: [trilha("ana", "conta-1"), trilha("bia", null), trilha("davi", "conta-desativada")],
    nextCursor: null,
  },
  "/team/lookup": lista([{
    usuarioId: "conta-1", nome: "Consolidadora Fictícia", email: "", status: "ativo",
    papeis: ["lider_consol"], pessoaId: "pessoa-da-conta-1", tiposFila: ["fonovisita", "conectar_celula"],
  }]),
  "/work-queue/snapshot": { ...lista([]), revision: "0".repeat(32) },
  "/contacts/lookup": lista(pessoas),
  "/cells/lookup": lista([{ id: "celula-1", nome: "Célula Fictícia", ativo: true, liderId: "lider-1" }]),
  // Resposta do servidor no fluxo de célula: ninguém é gravado como responsável.
  "/consolidacao/decisao": {
    status: "ok", decisaoId: "decisao-1", consolidacaoId: "trilha-caio", responsavel: null, prazoConexao: null,
  },
};

let container: HTMLDivElement;
let root: Root;
let equipeFalha: boolean;
let noConsolidar: Contact[];

beforeEach(() => {
  equipeFalha = false;
  noConsolidar = pessoas;
  estado.escondidas = new Set(["universidadeVida"]);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = new URL(url, "http://api.invalid").pathname;
    if (equipeFalha && path === "/team/lookup") return Response.json({}, { status: 500 });
    if (path === "/pipeline") return Response.json(lista(noConsolidar));
    return Response.json(rotas[path] ?? lista([]));
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

/** Repete a verificação enquanto as leituras assíncronas terminam. */
const espera = (verifica: () => void) =>
  vi.waitFor(async () => {
    await act(async () => { await new Promise((ok) => setTimeout(ok, 10)); });
    verifica();
  });
const render = (tela: ReactElement) => act(async () => { root.render(tela); });
const linha = (seletor: string, nome: string) =>
  [...container.querySelectorAll(`.people-work-list ${seletor}`)].find((el) => el.textContent?.includes(nome))?.textContent ?? "";
const nomesConcluidos = () => [...container.querySelectorAll(".people-table tbody .nm")].map((el) => el.textContent);
const blocoUv = () => [...container.querySelectorAll("details")]
  .find((el) => el.querySelector("summary")?.textContent === "Universidade da Vida: disponibilidade");
/** Como a tela descreve a consolidação concluída: no título da lista e no resumo. */
const tipoDosConcluidos = () => [...container.querySelectorAll(".panel-title, .stat")]
  .filter((el) => el.textContent?.includes("Consolidação concluída"))
  .map((el) => el.querySelector(".count, .delta")?.textContent);
const janela = () => document.querySelector('[role="dialog"]')!;
const clica = (dentro: ParentNode, texto: string) => act(async () => {
  [...dentro.querySelectorAll("button")].find((el) => el.textContent?.includes(texto))!.click();
});

it("Em acompanhamento: mostra o nome, diz quando não há responsável e não supõe o que não leu", async () => {
  await render(<ConsolidarScreen />);
  await espera(() => {
    expect(linha(".qitem", "Ana Fictícia")).toContain("Consolidador: Consolidadora Fictícia");
    expect(linha(".qitem", "Bia Fictícia")).toContain("Sem responsável");
    expect(linha(".qitem", "Caio Fictício")).toContain("Consolidador não informado");
    expect(linha(".qitem", "Davi Fictício")).toContain("Consolidador: Não identificado");
  });
});

it.each([
  ["uma pessoa em cada lista", 1, "1 pessoa"],
  ["duas pessoas em cada lista", 2, "2 pessoas"],
])("contagem com %s", async (_, quantas, esperado) => {
  noConsolidar = [...pessoas.slice(0, quantas), ...concluidas.slice(0, quantas)];
  await render(<ConsolidarScreen />);
  await espera(() => {
    expect(container.querySelector(".people-work-list .count")?.textContent).toBe(`${esperado} na lista`);
    expect(container.querySelector(".fcount")?.textContent).toBe(esperado);
  });
});

it("falha ao ler a equipe: avisa e não inventa nome", async () => {
  equipeFalha = true;
  await render(<ConsolidarScreen />);
  await espera(() => {
    expect(container.textContent).toContain("Nomes da equipe indisponíveis. Atualize para tentar novamente.");
    expect(linha(".qitem", "Ana Fictícia")).toContain("Consolidador: Não identificado");
  });
});

it.each([
  ["Consolidar", <ConsolidarScreen key="c" />, ".qitem"],
  ["Consolidação individual", <ConsolIndividualScreen key="i" />, "tbody tr"],
])("%s: Tentar novamente refaz a leitura que falhou, sem tirar a lista da tela", async (_, tela, seletor) => {
  equipeFalha = true;
  await render(tela);
  await espera(() => expect(container.textContent).toContain("Nomes da equipe indisponíveis."));
  const repetir = [...container.querySelectorAll("button")].filter((el) => el.textContent === "Tentar novamente");
  expect(repetir).toHaveLength(1);

  equipeFalha = false;
  await act(async () => { repetir[0]!.click(); });
  expect(linha(seletor, "Bia Fictícia")).not.toBe("");
  await espera(() => {
    expect(linha(seletor, "Ana Fictícia")).toContain("Consolidadora Fictícia");
    expect(container.textContent).not.toContain("Nomes da equipe indisponíveis.");
  });
});

it.each([
  ["Ana Fictícia", "Consolidador: Consolidadora Fictícia"],
  ["Bia Fictícia", "Sem responsável"],
  ["Caio Fictício", "Consolidador não informado"],
])("Ver progresso de %s: a janela diz %s, como a lista", async (nome, esperado) => {
  await render(<ConsolidarScreen />);
  await espera(() => expect(linha(".qitem", "Ana Fictícia")).toContain("Consolidadora Fictícia"));
  await act(async () => {
    container.querySelector<HTMLButtonElement>(`button[aria-label="Ver progresso de ${nome}"]`)!.click();
  });
  expect(janela().querySelector(".recip")?.textContent).toContain(esperado);
});

it("Consolidação individual: a coluna Consolidador segue a mesma regra", async () => {
  await render(<ConsolIndividualScreen />);
  await espera(() => {
    expect(linha("tbody tr", "Ana Fictícia")).toContain("Consolidadora Fictícia");
    expect(linha("tbody tr", "Bia Fictícia")).toContain("Sem responsável");
    expect(linha("tbody tr", "Caio Fictício")).toContain("Não informado");
  });
});

it("decisão de quem já participa de célula: o aviso diz que falta convidar alguém", async () => {
  await render(<ConsolidarScreen />);
  await clica(container, "Lançar decisão");
  await espera(() => expect(janela().textContent).toContain("Célula Fictícia"));
  await clica(janela(), "Caio Fictício");
  await clica(janela(), "Célula Fictícia");
  await clica(janela().querySelector(".modal-foot")!, "Lançar decisão");
  await espera(() => {
    const aviso = container.querySelector(".toast")?.textContent;
    expect(aviso).toBe("Decisão registrada, sem responsável. Convide alguém em Aceite da fonovisita.");
  });
});

it("Universidade da Vida escondida: o bloco some e quem concluiu continua em Consolidação concluída", async () => {
  noConsolidar = [...pessoas, ...concluidas];
  await render(<ConsolidarScreen />);
  await espera(() => expect(nomesConcluidos()).toEqual(concluidas.map((p) => p.nome)));
  expect(blocoUv()).toBeUndefined();
  expect(container.textContent).not.toContain("Universidade da Vida");
  expect(container.textContent).not.toContain("Abrir turma da UV");
  expect(tipoDosConcluidos()).toEqual(["· individual", "individual"]);
});

it("Universidade da Vida de volta: o bloco reaparece, com as pessoas e o botão", async () => {
  estado.escondidas.clear();
  noConsolidar = [...pessoas, ...concluidas];
  await render(<ConsolidarScreen />);
  await espera(() => expect(blocoUv()?.querySelectorAll(".list-row")).toHaveLength(5));
  expect(blocoUv()!.textContent).toContain("Abrir turma da UV");
  expect(nomesConcluidos()).toHaveLength(6);
  expect(tipoDosConcluidos()).toEqual(["· individual e/ou UV", "individual e/ou UV"]);
});
