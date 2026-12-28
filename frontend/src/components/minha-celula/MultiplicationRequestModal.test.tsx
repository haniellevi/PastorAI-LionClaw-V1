// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  resubmit: vi.fn(),
  contacts: vi.fn(),
  toast: vi.fn(),
  close: vi.fn(),
  created: vi.fn(),
}));

vi.mock("@/lib/cell-requests-api", () => ({
  createRequest: mocks.create,
  resubmitRequest: mocks.resubmit,
  CellRequestConflictError: class extends Error {},
}));

vi.mock("@/lib/contacts-api", () => ({
  fetchContacts: mocks.contacts,
}));

import { MultiplicationRequestModal } from "./MultiplicationRequestModal";
import type { CellRequest } from "@/lib/cell-requests-api";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const members = [
  { pessoa_id: "paula", nome: "Paula Teste", papel: "membro", ativo: true },
  { pessoa_id: "marta", nome: "Marta Membro", papel: "membro", ativo: true },
  { pessoa_id: "otavio", nome: "Otavio Anfitriao", papel: "membro", ativo: true },
];

let container: HTMLDivElement;
let root: Root;

function campo(rotulo: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null {
  const label = [...container.querySelectorAll("label")].find((item) => item.textContent === rotulo);
  return label ? container.querySelector(`[id="${label.htmlFor}"]`) : null;
}

async function preencher(rotulo: string, valor: string) {
  const alvo = campo(rotulo);
  if (!alvo) throw new Error(`Campo não encontrado: ${rotulo}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(alvo), "value")!.set!.call(alvo, valor);
    alvo.dispatchEvent(new Event(alvo.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}

async function clicar(nome: string) {
  const botao = [...container.querySelectorAll("button")].find((item) => item.textContent === nome);
  if (!botao) throw new Error(`Botão não encontrado: ${nome}`);
  await act(async () => botao.click());
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.contacts.mockResolvedValue({ items: [] });
  mocks.create.mockResolvedValue({});
  mocks.resubmit.mockResolvedValue({});
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("MultiplicationRequestModal — campos completos aceitos pelo servidor", () => {
  it("envia dia, horário, endereço, anfitrião, auxiliar e data prevista ao solicitar multiplicação", async () => {
    await act(async () => {
      root.render(
        <MultiplicationRequestModal
          token="tok"
          cellId="celula-origem"
          members={members}
          onClose={mocks.close}
          onToast={mocks.toast}
          onCreated={mocks.created}
        />,
      );
    });

    await preencher("Nome da nova célula", "Célula Esperança");
    await preencher("Novo líder", "marta");
    await preencher("Dia da reunião (opcional)", "Quinta-feira");
    await preencher("Horário (opcional)", "20:00");
    await preencher("Endereço (opcional)", "Rua das Acácias, 120, Centro");
    await preencher("Anfitrião (opcional)", "otavio");
    await preencher("Auxiliar (opcional)", "paula");
    await preencher("Data prevista (opcional)", "2027-03-15");
    await preencher("Descendência (opcional)", "G12 Sul");

    await clicar("Enviar solicitação");

    expect(mocks.create).toHaveBeenCalledExactlyOnceWith("tok", {
      celula_id: "celula-origem",
      tipo: "multiplicacao",
      payload_proposto: {
        nome_nova_celula: "Célula Esperança",
        novo_lider_id: "marta",
        membros_transferidos_ids: ["marta"],
        dia_reuniao: "Quinta-feira",
        horario: "20:00",
        endereco: "Rua das Acácias, 120, Centro",
        anfitriao_id: "otavio",
        auxiliar_id: "paula",
        data_prevista: "2027-03-15",
        descendencia: "G12 Sul",
      },
    });
  });

  it("sem o que é obrigatório, o erro sai junto de Enviar e o rascunho continua", async () => {
    await act(async () => {
      root.render(
        <MultiplicationRequestModal
          token="tok"
          cellId="celula-origem"
          members={members}
          onClose={mocks.close}
          onToast={mocks.toast}
          onCreated={mocks.created}
        />,
      );
    });

    await preencher("Endereço (opcional)", "Rua das Acácias, 120, Centro");
    await clicar("Enviar solicitação");

    expect(container.querySelector('[role="alert"]')!.textContent).toBe("Informe o nome da nova célula.");
    // O botão fica no fim de uma janela comprida: o aviso no alto não seria visto.
    expect(container.querySelector(".modal-foot")!.previousElementSibling!.textContent).toBe("Informe o nome da nova célula.");
    expect(mocks.create).not.toHaveBeenCalled();
    expect(campo("Endereço (opcional)")!.value).toBe("Rua das Acácias, 120, Centro");

    await preencher("Nome da nova célula", "Célula Esperança");
    await preencher("Novo líder", "marta");
    await clicar("Enviar solicitação");
    expect(mocks.create).toHaveBeenCalledOnce();
  });

  it("no reenvio, pré-preenche e permite alterar ou limpar os seis campos opcionais, inclusive anfitrião de fora", async () => {
    const request: CellRequest = {
      id: "req-mult-1",
      celula_id: "celula-origem",
      solicitante_id: "lider-1",
      pessoa_id: null,
      tipo: "multiplicacao",
      status: "ajuste_solicitado",
      payload_proposto: {
        nome_nova_celula: "Célula Filha",
        novo_lider_id: "marta",
        membros_transferidos_ids: ["marta", "paula"],
        dia_reuniao: "Terça-feira",
        horario: "19:30",
        endereco: "Rua Antiga, 10",
        anfitriao_id: "bento",
        auxiliar_id: "paula",
        data_prevista: "2027-02-20",
        descendencia: "G12 Norte",
      },
      payload_atual: null,
      motivo: null,
      observacao_central: "Ajuste o endereço e a data.",
      decidido_por: null,
      decidido_em: null,
      created_at: null,
      updated_at: null,
      nomes_citados: { bento: "Bento Anfitrião" },
    };

    await act(async () => {
      root.render(
        <MultiplicationRequestModal
          token="tok"
          cellId="celula-origem"
          members={members}
          request={request}
          onClose={mocks.close}
          onToast={mocks.toast}
          onCreated={mocks.created}
        />,
      );
    });

    expect(campo("Dia da reunião (opcional)")!.value).toBe("Terça-feira");
    expect(campo("Horário (opcional)")!.value).toBe("19:30");
    expect(campo("Endereço (opcional)")!.value).toBe("Rua Antiga, 10");
    expect(campo("Anfitrião (opcional)")!.value).toBe("bento");
    expect(campo("Auxiliar (opcional)")!.value).toBe("paula");
    expect(campo("Data prevista (opcional)")!.value).toBe("2027-02-20");
    expect(container.textContent).toContain("Este pedido cita alguém que não está na sua célula.");

    await preencher("Endereço (opcional)", "Rua Nova, 50");
    await preencher("Auxiliar (opcional)", "");
    await preencher("Data prevista (opcional)", "2027-04-01");
    await clicar("Reenviar solicitação");

    expect(mocks.resubmit).toHaveBeenCalledExactlyOnceWith("tok", "req-mult-1", {
      nome_nova_celula: "Célula Filha",
      novo_lider_id: "marta",
      membros_transferidos_ids: ["paula", "marta"],
      dia_reuniao: "Terça-feira",
      horario: "19:30",
      endereco: "Rua Nova, 50",
      anfitriao_id: "bento",
      auxiliar_id: null,
      data_prevista: "2027-04-01",
      descendencia: "G12 Norte",
    });
  });

  it.each([
    ["pedido novo", undefined, "Nome da nova célula"],
    ["devolvido sem observação", null, "Nome da nova célula"],
    ["devolvido com observação", "Ajuste o endereço e a data.", null],
  ])("%s: por onde a janela começa", async (_caso, observacao_central, rotulo) => {
    const request =
      observacao_central === undefined
        ? undefined
        : ({ id: "req-mult-1", tipo: "multiplicacao", payload_proposto: {}, observacao_central } as unknown as CellRequest);
    await act(async () => {
      root.render(
        <MultiplicationRequestModal
          token="tok"
          cellId="celula-origem"
          members={members}
          request={request}
          onClose={mocks.close}
          onToast={mocks.toast}
          onCreated={mocks.created}
        />,
      );
    });

    // Com observação, o foco no Nome rolaria a janela e esconderia o que a Central escreveu.
    if (rotulo) expect(document.activeElement).toBe(campo(rotulo));
    else {
      expect(document.activeElement?.closest('[role="dialog"]')).not.toBeNull();
      expect(document.activeElement?.closest("form")).toBeNull();
    }
  });
});
