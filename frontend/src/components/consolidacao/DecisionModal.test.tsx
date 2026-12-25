// @vitest-environment jsdom
/**
 * O que a janela promete precisa ser o que o servidor faz: lançar decisão não
 * grava responsável nem avisa ninguém, toda decisão põe a fonovisita na fila, e
 * a pendência de célula do visitante fecha com o vínculo.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { CellSummary } from "@/lib/cells-api";
import type { Contact } from "@/lib/contacts-api";

import { DecisionModal } from "./DecisionModal";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const contact = { id: "pessoa-1", nome: "Pessoa fictícia" } as Contact;
const cell = { id: "celula-1", nome: "Célula fictícia", ativo: true, liderId: "lider-1" } as CellSummary;

let container: HTMLDivElement;
let root: Root;
const onSubmit = vi.fn();

beforeEach(() => {
  onSubmit.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(
    <DecisionModal contacts={[contact]} cells={[cell]} busy={false} error={null} onClose={() => {}} onSubmit={onSubmit} />,
  ));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const texto = () => (document.querySelector("form")?.textContent ?? "").replace(/\s+/g, " ");
const nota = () => (document.querySelector(".flow-note")?.textContent ?? "").replace(/\s+/g, " ");

it("quem já participa de célula: diz que fica sem responsável e qual é o próximo passo", () => {
  expect(nota()).toContain("sem responsável");
  expect(nota()).toContain("Aceite da fonovisita");
  expect(nota()).toContain("Atualizar convites");
  expect(nota()).toContain("sem prazo para conectar à célula");
  // A fila não mostra prazo na fonovisita: a janela não promete um.
  expect(nota()).toContain("A fonovisita entra na fila. Próximo passo");
  expect(nota()).not.toContain("24h");
  // Nada disso acontece no servidor.
  expect(texto()).not.toMatch(/assum/i);
  expect(texto()).not.toMatch(/avisad|notificad/i);
});

it("visitante: avisa, antes de confirmar, o prazo da célula e como fechar essa pendência", () => {
  act(() => document.querySelector<HTMLInputElement>('input[value="visitante"]')!.click());
  expect(nota()).toContain("prazo de 24h para conectar a pessoa a uma célula");
  expect(nota()).toContain("A fonovisita também entra na fila. Atrasos são escalados");
  expect(nota().match(/24h/g)).toHaveLength(1);
  expect(nota()).toContain("A pendência de célula fecha pelo botão Vincular célula, no cadastro da pessoa");
  // Se a pendência aberta impede arquivar depende da versão do servidor: a janela não promete.
  expect(nota()).not.toMatch(/arquiv/i);
  expect(onSubmit).not.toHaveBeenCalled();
});
