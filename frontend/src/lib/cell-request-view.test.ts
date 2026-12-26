import { describe, expect, it } from "vitest";

import type { CellRequest } from "./cell-requests-api";
import { citedPeople, proposalRows, requestTypeLabel } from "./cell-request-view";

const PAULA = "33333333-0000-4000-8000-000000000003";
const MARTA = "33333333-0000-4000-8000-000000000004";
const OTAVIO = "33333333-0000-4000-8000-000000000005";
const DESTINO = "22222222-0000-4000-8000-000000000002";
const NOMES = {
  [PAULA]: "Paula Teste",
  [MARTA]: "Marta Membro",
  [OTAVIO]: "Otavio Anfitriao",
  [DESTINO]: "Célula Destino",
};
const CODIGO = /[0-9a-f]{8}-[0-9a-f]{4}-|_/;

const pedido = (over: Partial<CellRequest>): CellRequest => ({
  id: "s1",
  celula_id: "c1",
  solicitante_id: null,
  pessoa_id: null,
  tipo: "alterar_dia",
  status: "aguardando",
  payload_proposto: {},
  payload_atual: null,
  motivo: null,
  observacao_central: null,
  decidido_por: null,
  decidido_em: null,
  created_at: null,
  updated_at: null,
  nomes_citados: NOMES,
  ...over,
});

const linhas = (request: CellRequest) =>
  proposalRows(request).map(({ label, before, after }) =>
    before ? `${label}: antes ${before}, depois ${after}` : `${label}: ${after}`,
  );

describe("proposalRows — a proposta em palavras", () => {
  it.each<[string, Record<string, unknown>, string[]]>([
    ["alterar_dia", { dia_reuniao: "Quinta-feira" }, ["Dia da reunião: Quinta-feira"]],
    ["alterar_horario", { horario: "20:00" }, ["Horário: 20:00"]],
    ["alterar_endereco", { endereco: "Rua Inventada, 20" }, ["Endereço: Rua Inventada, 20"]],
    ["alterar_anfitriao", { anfitriao_id: MARTA }, ["Anfitrião: Marta Membro"]],
    ["alterar_auxiliar", { auxiliar_id: PAULA }, ["Auxiliar: Paula Teste"]],
    [
      "transferir_membro",
      { pessoa_id: MARTA, celula_destino_id: DESTINO, motivo: null },
      ["Membro: Marta Membro", "Célula de destino: Célula Destino"],
    ],
    ["remover_membro", { pessoa_id: MARTA, motivo: "Mudou de cidade" }, ["Membro: Marta Membro", "Motivo: Mudou de cidade"]],
    [
      "multiplicacao",
      {
        idempotency_key: "chave-interna",
        nome_nova_celula: "Célula Filha",
        novo_lider_id: PAULA,
        membros_transferidos_ids: [PAULA, MARTA],
        dia_reuniao: null,
        horario: "19:00",
        endereco: null,
        anfitriao_id: OTAVIO,
        auxiliar_id: null,
        data_prevista: "2027-01-05",
        descendencia: "",
      },
      [
        "Nome da nova célula: Célula Filha",
        "Novo líder: Paula Teste",
        "Membros que vão para a nova célula: Paula Teste, Marta Membro",
        "Horário: 19:00",
        "Anfitrião: Otavio Anfitriao",
        "Data prevista: 5 de janeiro de 2027",
      ],
    ],
  ])("%s", (tipo, payload_proposto, esperado) => {
    expect(linhas(pedido({ tipo, payload_proposto }))).toEqual(esperado);
  });

  it("abertura de célula usa o nome do candidato que já vinha no pedido e mostra o bairro quando informado", () => {
    const request = pedido({
      tipo: "abrir_celula",
      payload_proposto: {
        nome: "Célula Nova",
        cobertura_espiritual: "Pastor Exemplo",
        novo_lider_id: MARTA,
        endereco: "Rua Inventada, 20",
        bairro: "Centro",
      },
      candidato_id: MARTA,
      candidato_nome: "Marta Membro",
      nomes_citados: undefined,
    });
    expect(linhas(request)).toEqual([
      "Nome da célula: Célula Nova",
      "Cobertura espiritual: Pastor Exemplo",
      "Novo líder: Marta Membro",
      "Endereço: Rua Inventada, 20",
      "Bairro: Centro",
    ]);
  });

  it("omite o bairro quando não informado", () => {
    const request = pedido({
      tipo: "abrir_celula",
      payload_proposto: { nome: "Célula Nova", cobertura_espiritual: "Pastor Exemplo", novo_lider_id: MARTA, bairro: "   " },
      candidato_id: MARTA,
      candidato_nome: "Marta Membro",
      nomes_citados: undefined,
    });
    expect(linhas(request)).toEqual([
      "Nome da célula: Célula Nova",
      "Cobertura espiritual: Pastor Exemplo",
      "Novo líder: Marta Membro",
    ]);
  });

  it("mostra o antes e o depois só quando o pedido traz os dois", () => {
    const payload_proposto = { dia_reuniao: "Quinta-feira" };
    expect(linhas(pedido({ payload_proposto, payload_atual: { dia_reuniao: "Terça-feira" } }))).toEqual([
      "Dia da reunião: antes Terça-feira, depois Quinta-feira",
    ]);
    for (const payload_atual of [null, {}, { dia_reuniao: null }, { horario: "19:30" }]) {
      expect(linhas(pedido({ payload_proposto, payload_atual }))).toEqual(["Dia da reunião: Quinta-feira"]);
    }
  });

  it("não repete na proposta o motivo que o pedido já mostra", () => {
    const request = pedido({
      tipo: "remover_membro",
      payload_proposto: { pessoa_id: MARTA, motivo: "Mudou de cidade" },
      motivo: "Mudou de cidade",
    });
    expect(linhas(request)).toEqual(["Membro: Marta Membro"]);
  });

  it("sem os nomes, diz que não estão disponíveis e nunca mostra o código", () => {
    const request = pedido({
      tipo: "multiplicacao",
      payload_proposto: {
        idempotency_key: "chave-interna",
        nome_nova_celula: "Célula Filha",
        novo_lider_id: PAULA,
        membros_transferidos_ids: [PAULA, MARTA],
        campo_futuro: { id: OTAVIO },
      },
    });
    expect(linhas({ ...request, nomes_citados: undefined })).toEqual([
      "Nome da nova célula: Célula Filha",
      "Novo líder: Nome não disponível",
      "Membros que vão para a nova célula: 2 pessoas sem nome disponível",
    ]);
    const parcial = linhas({ ...request, nomes_citados: { [PAULA]: "Paula Teste" } });
    expect(parcial).toContain("Membros que vão para a nova célula: Paula Teste, 1 pessoa sem nome disponível");
    expect(parcial.join(" ")).not.toMatch(CODIGO);
  });
});

describe("citedPeople — pessoas que o pedido cita", () => {
  it("segue a ordem do servidor e deixa de fora a célula de destino", () => {
    const request = pedido({
      tipo: "transferir_membro",
      payload_proposto: { pessoa_id: MARTA, celula_destino_id: DESTINO },
      nomes_citados: { [MARTA]: "Marta Membro", [DESTINO]: "Célula Destino" },
    });
    expect(citedPeople(request)).toEqual(["Marta Membro"]);
  });

  it.each([[undefined], [null], [{}]])("sem nomes (%j), não cita ninguém", (nomes_citados) => {
    expect(citedPeople(pedido({ nomes_citados }))).toEqual([]);
  });
});

it("tipo que o painel não conhece vira palavra comum, não código", () => {
  expect(requestTypeLabel("alterar_anfitriao")).toBe("Alterar anfitrião");
  expect(requestTypeLabel("abrir_celula")).toBe("Abertura de célula");
  expect(requestTypeLabel("tipo_futuro")).toBe("Solicitação");
});
