// @vitest-environment jsdom
/**
 * O que a janela promete precisa ser o que o servidor faz: lançar decisão não
 * grava responsável nem avisa ninguém, a pendência de célula do visitante só
 * fecha com o vínculo, e pendência aberta impede arquivar a pessoa.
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
  // Nada disso acontece no servidor.
  expect(texto()).not.toMatch(/assum/i);
  expect(texto()).not.toMatch(/avisad|notificad/i);
});

it("visitante: avisa, antes de confirmar, que a pendência só fecha com o vínculo e impede arquivar", () => {
  act(() => document.querySelector<HTMLInputElement>('input[value="visitante"]')!.click());
  expect(nota()).toContain("só fecha quando a pessoa for vinculada a uma célula");
  expect(nota()).toContain("Com pendência aberta, não é possível arquivar a pessoa");
  // Vincular não libera sozinho: a pendência da fonovisita continua aberta.
  expect(nota()).not.toMatch(/até lá/i);
  expect(onSubmit).not.toHaveBeenCalled();
});
