// @vitest-environment jsdom
/**
 * Gate 7 (Onda 4A): regressão do item da fila pastoral — a repaginação visual
 * NÃO pode mudar o conjunto de ações nem a ação principal de cada tipo:
 *  - visitante/conectar_celula → principal "Conectar à célula" quando permitido;
 *  - fonovisita → principal "Fonovisita" (semântica intacta — mesmo callback);
 *  - atendimento/relatorio → principal "Assumir";
 *  - Assumir presente em todos os tipos; Anotação somente quando autorizada;
 *    Atribuir e Concluir quando permitidos;
 *  - assumido → "Assumido" desabilitado; busy → tudo desabilitado.
 *
 * Sem JSX (createElement): o tsconfig do Next usa jsx:"preserve".
 */
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkItem } from "@/lib/dashboard-api";

import { WorkQueueItem } from "./WorkQueueItem";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const baseItem = (over: Partial<WorkItem>): WorkItem => ({
  id: "q1",
  tipo: "visitante",
  titulo: "Conectar Ana Souza a uma célula",
  contexto: "Nova pessoa",
  status: "pendente",
  pessoaId: "p1",
  responsavelId: null,
  prioridade: 1,
  canMessage: true,
  prazo: new Date(Date.now() + 3600e3).toISOString(),
  ...over,
});

const noop = () => {};
const callbacks = {
  onAssume: noop,
  onAssign: noop,
  onMessage: noop,
  onLinkCell: noop,
  onFonovisita: noop,
  onResolve: noop,
};

let container: HTMLDivElement;
let root: Root;

function render(item: WorkItem, extra: Record<string, unknown> = {}) {
  act(() => {
    root.render(
      h(WorkQueueItem, {
        item,
        now: Date.now(),
        responsibleName: null,
        canLinkCell: true,
        canAssignQueue: true,
        canReassign: false,
        canResolve: false,
        ...callbacks,
        ...extra,
      }),
    );
  });
}

/** Botões da linha por rótulo → { primary, disabled }. */
function buttons(): Map<string, { primary: boolean; disabled: boolean }> {
  const map = new Map<string, { primary: boolean; disabled: boolean }>();
  container.querySelectorAll<HTMLButtonElement>(".dh-item-actions button").forEach((b) => {
    map.set(b.textContent!.trim(), {
      primary: b.classList.contains("ds-btn--primary"),
      disabled: b.disabled,
    });
  });
  return map;
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("WorkQueueItem — ação principal por tipo (Gate 7)", () => {
  it("visitante/conectar_celula: 'Conectar à célula' primária + Assumir/Atribuir/Anotação presentes", () => {
    for (const tipo of ["visitante", "conectar_celula"]) {
      render(baseItem({ tipo }));
      const b = buttons();
      expect([...b.keys()]).toEqual(["Conectar à célula", "Assumir", "Atribuir", "Anotação"]);
      expect(b.get("Conectar à célula")!.primary).toBe(true);
      expect(b.get("Assumir")!.primary).toBe(false);
    }
  });

  it("capacidade negada oculta vínculo e preserva as demais ações", () => {
    const onLinkCell = vi.fn();
    render(baseItem({ tipo: "visitante" }), { canLinkCell: false, onLinkCell });

    const b = buttons();
    expect([...b.keys()]).toEqual(["Assumir", "Atribuir", "Anotação"]);
    expect(b.get("Assumir")!.primary).toBe(true);
    expect(onLinkCell).not.toHaveBeenCalled();
  });

  it("capacidade de atribuição negada oculta Atribuir e preserva Assumir", () => {
    const onAssign = vi.fn();
    const onAssume = vi.fn();
    render(baseItem({ tipo: "atendimento" }), {
      canAssignQueue: false,
      onAssign,
      onAssume,
    });

    expect([...buttons().keys()]).toEqual(["Assumir", "Anotação"]);
    act(() => buttonWithText("Assumir")?.click());
    expect(onAssume).toHaveBeenCalledTimes(1);
    expect(onAssign).not.toHaveBeenCalled();
  });

  it("capacidade de anotação negada oculta o CTA e mantém o handler inerte", () => {
    const onMessage = vi.fn();
    render(baseItem({ tipo: "atendimento", canMessage: false }), { onMessage });

    expect([...buttons().keys()]).toEqual(["Assumir", "Atribuir"]);
    expect(buttonWithText("Anotação")).toBeUndefined();
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("fonovisita: 'Fonovisita' primária, sem perder Assumir/Atribuir/Anotação", () => {
    render(baseItem({ tipo: "fonovisita" }));
    const b = buttons();
    expect([...b.keys()]).toEqual(["Fonovisita", "Assumir", "Atribuir", "Anotação"]);
    expect(b.get("Fonovisita")!.primary).toBe(true);
  });

  it("atendimento/relatorio: 'Assumir' primária", () => {
    for (const tipo of ["atendimento", "relatorio"]) {
      render(baseItem({ tipo }));
      const b = buttons();
      expect([...b.keys()]).toEqual(["Assumir", "Atribuir", "Anotação"]);
      expect(b.get("Assumir")!.primary).toBe(true);
    }
  });

  it("assumido: botão vira 'Assumido' e fica desabilitado; demais seguem ativos", () => {
    render(baseItem({ tipo: "atendimento", status: "assumido" }));
    const b = buttons();
    expect(b.get("Assumido")!.disabled).toBe(true);
    expect(b.get("Atribuir")!.disabled).toBe(false);
    expect(b.get("Anotação")!.disabled).toBe(false);
  });

  it("busy: todas as ações desabilitadas", () => {
    render(baseItem({ tipo: "visitante" }), { busy: true, canResolve: true });
    for (const [, meta] of buttons()) expect(meta.disabled).toBe(true);
    for (const button of container.querySelectorAll("button")) {
      expect(button.getAttribute("aria-busy")).toBe("true");
    }
  });

  it.each([
    ["visitante", "Conectar à célula"],
    ["conectar_celula", "Conectar à célula"],
    ["fonovisita", "Fonovisita"],
    ["atendimento", "Assumir"],
    ["relatorio", "Assumir"],
  ])("%s: quem pode concluir vê 'Concluir' logo depois de '%s'", (tipo, principal) => {
    const onResolve = vi.fn();
    const item = baseItem({ tipo, titulo: "Cuidar de Ana Souza" });
    render(item, { canResolve: true, onResolve });

    expect([...buttons().keys()].slice(0, 2)).toEqual([principal, "Concluir"]);
    expect(buttons().get("Concluir")!.primary).toBe(false);
    const concluir = buttonWithText("Concluir")!;
    expect(concluir.closest("details")).toBeNull();
    expect(concluir.getAttribute("aria-label")).toBe("Concluir: Cuidar de Ana Souza");

    act(() => concluir.click());
    expect(onResolve).toHaveBeenCalledExactlyOnceWith(item);
  });

  it("quem pode trocar o responsável vê 'Trocar responsável' no item que já está com alguém", () => {
    const onAssign = vi.fn();
    const item = baseItem({ titulo: "Atender Ana Souza", responsavelId: "u2", status: "assumido" });
    render(item, { canReassign: true, onAssign });

    expect([...buttons().keys()]).toEqual([
      "Conectar à célula",
      "Assumido",
      "Trocar responsável",
      "Anotação",
    ]);
    const trocar = buttonWithText("Trocar responsável")!;
    expect(trocar.getAttribute("aria-label")).toBe("Trocar responsável: Atender Ana Souza");
    expect(container.querySelector("summary")?.textContent).toBe(
      "Assumir ou Trocar responsável ou Registrar anotação: Atender Ana Souza",
    );

    act(() => trocar.click());
    expect(onAssign).toHaveBeenCalledExactlyOnceWith(item);
  });

  it.each([
    ["o item não tem responsável", null, true],
    ["a pessoa não pode trocar", "u2", false],
  ] as const)("continua 'Atribuir' quando %s", (_caso, responsavelId, canReassign) => {
    render(baseItem({ responsavelId }), { canReassign });

    expect(buttonWithText("Atribuir")).toBeDefined();
    expect(buttonWithText("Trocar responsável")).toBeUndefined();
  });

  it("expõe a linha como item e dá contexto às ações repetidas", () => {
    render(baseItem({ tipo: "atendimento", titulo: "Atender Ana Souza" }));

    expect(container.querySelector('.dh-item[role="listitem"]')).not.toBeNull();
    expect(buttonWithText("Assumir")?.getAttribute("aria-label")).toBe(
      "Assumir: Atender Ana Souza",
    );
    expect(buttonWithText("Atribuir")?.getAttribute("aria-label")).toBe(
      "Atribuir responsável: Atender Ana Souza",
    );
    expect(buttonWithText("Anotação")?.getAttribute("aria-label")).toBe(
      "Registrar anotação interna: Atender Ana Souza",
    );
    expect(container.querySelector("summary")?.textContent).toBe(
      "Atribuir ou Registrar anotação: Atender Ana Souza",
    );
  });

  it("callbacks preservados: clique dispara o handler correto", () => {
    const onLinkCell = vi.fn();
    const onFonovisita = vi.fn();
    render(baseItem({ tipo: "conectar_celula" }), { onLinkCell });
    act(() => {
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent!.includes("Conectar à célula"))!
        .click();
    });
    expect(onLinkCell).toHaveBeenCalledTimes(1);

    render(baseItem({ tipo: "fonovisita" }), { onFonovisita });
    act(() => {
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent!.includes("Fonovisita"))!
        .click();
    });
    expect(onFonovisita).toHaveBeenCalledTimes(1);
  });

  it("conflito de concorrência renderiza com role=alert", () => {
    render(baseItem({ tipo: "relatorio" }), { conflict: "Já tratado por Ana Lima" });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Já tratado por Ana Lima");
  });
});

describe("WorkQueueItem — de quem é a pendência", () => {
  const titulo = () => container.querySelector(".dh-item-title")!.textContent;

  it.each([
    ["conectar_celula", "Conectar nova decisao a uma celula", "Conectar nova decisão a uma célula"],
    ["atendimento", "Escalonamento SLA: Consolidação aguardando conexão", "Escalonamento SLA: Consolidação aguardando conexão"],
  ])("%s: o nome aparece no título e em cada ação", (tipo, gravado, texto) => {
    render(baseItem({ tipo, titulo: gravado, pessoaNome: "Caio Exemplo" }), { canResolve: true });

    expect(titulo()).toBe(`${texto} · Caio Exemplo`);
    const acoes = [...container.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
    expect(acoes.length).toBeGreaterThan(3);
    for (const acao of acoes) expect(acao).toMatch(/: .+ · Caio Exemplo$/);
    expect(container.querySelector("summary .sr-only")?.textContent).toBe(`: ${texto} · Caio Exemplo`);
  });

  it.each([
    ["Fonovisita: José Antônio", "José Antônio"],
    ["Escalonamento SLA: Fonovisita: JOSE  ANTONIO", "José Antônio"],
    ["Conectar Ana D'Ávila a uma célula", "Ana D’Avila"],
  ])("não repete o nome que o título já traz: %s", (texto, pessoaNome) => {
    render(baseItem({ titulo: texto, pessoaNome }));

    expect(titulo()).toBe(texto);
  });

  it("nome curto dentro de outra palavra não conta como dito", () => {
    render(baseItem({ titulo: "Falar com Mariana Lima", pessoaNome: "Ana" }));

    expect(titulo()).toBe("Falar com Mariana Lima · Ana");
  });

  it.each([[undefined], [null], ["  "]])("sem o nome (%j), o título fica como hoje", (pessoaNome) => {
    render(baseItem({ titulo: "Acolher quem visitou o culto", pessoaNome }));

    expect(titulo()).toBe("Acolher quem visitou o culto");
  });
});

describe("WorkQueueItem — textos que o servidor grava com código ou sem acento", () => {
  const CODIGO = "6f44bbd1-2c53-4c0e-9d8a-1f2e3d4c5b6a";
  const contexto = () => container.querySelector(".dh-item-meta")?.textContent;

  it.each([
    ["Conectar nova decisao a uma celula", "Conectar nova decisão a uma célula"],
    ["Escalonamento SLA: Conectar nova decisao a uma celula", "Escalonamento SLA: Conectar nova decisão a uma célula"],
  ])("o título antigo aparece com acento: %s", (gravado, mostrado) => {
    render(baseItem({ titulo: gravado }));

    expect(container.querySelector(".dh-item-title")?.textContent).toBe(mostrado);
  });

  it.each([
    [`Decisao ${CODIGO} (visitante) — conectar em ate 24h`, "Decisão de visitante. Conectar em até 24h"],
    [`Decisão ${CODIGO} (visitante), conectar em até 24h`, "Decisão de visitante. Conectar em até 24h"],
    [`SLA fonovisita sem resposta do líder (work_queue:${CODIGO})`, "SLA fonovisita sem resposta do líder"],
    [`SLA relatorio sem resposta do líder (work_queue:${CODIGO})`, "SLA relatório sem resposta do líder"],
    [`SLA conexao sem resposta do líder (consolidacao:${CODIGO})`, "SLA conexão sem resposta do líder"],
  ])("o contexto aparece em palavras e sem código: %s", (gravado, mostrado) => {
    render(baseItem({ contexto: gravado }));

    expect(contexto()).toBe(mostrado);
  });

  it.each([
    "Fonovisita para Camila Contato",
    "Decisao do conselho (visitante) — conectar em ate 24h",
    `Decisao ${CODIGO} (visitante) — conectar em ate 24h. Falar com a mãe antes`,
    `Decisão ${CODIGO} (visitante), conectar em até 24h. Falar com a mãe antes`,
    `Combinado com a Ana: SLA fonovisita sem resposta do líder (work_queue:${CODIGO})`,
    `SLA visita sem resposta do líder (work_queue:${CODIGO})`,
  ])("texto de outro formato aparece inteiro: %s", (gravado) => {
    render(baseItem({ contexto: gravado }));

    expect(contexto()).toBe(gravado);
  });
});

function buttonWithText(text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === text,
  );
}
