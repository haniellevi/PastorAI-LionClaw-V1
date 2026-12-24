import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

import type { Contact, UpdateContactInput } from "../src/lib/contacts-api";
import { detalheV1Sintetico } from "../src/lib/enviar-detalhe.test-fixtures";
import {
  API_URL,
  APP_URL,
  armBrowserSafety,
  expectCleanBrowser,
  loginThroughUi,
  resetHarness,
} from "./support/helpers";

const CELULA = {
  id: "reencontro-celula", nome: "Célula sem líder", liderId: null, liderNome: null, ativo: true,
  coberturaEspiritual: "Cobertura de exemplo", diaReuniao: "Quarta-feira", horario: "19:30", membros: 0, visitantes: 0,
};
const cors = {
  "Access-Control-Allow-Origin": APP_URL,
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, PATCH, OPTIONS",
  "Cache-Control": "no-store",
};

/** Uma pessoa com acesso ativo ao painel; o servidor de mentira guarda a marca como o de verdade. */
async function servidor(page: Page) {
  const pessoa: Contact = {
    id: "reencontro-pessoa", nome: "Paula Laboratório", telefone: "5500000000000", email: null, genero: null,
    tipo: "membro", etapa: "discipular", subetapa: null, acompanhamento: null, semInteresse: false,
    semInteresseMotivo: null, presencasCelula: 0, aceitouJesus: true, celulaId: null, liderId: null,
    aptoLider: false, liderDeCelula: false, arquivada: false,
  };
  const gravacoes: UpdateContactInput[] = [];
  const lista = (items: unknown[]) => ({ items, page: 1, pageSize: 25, total: items.length });
  await page.route(`${API_URL}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const responder = (status: number, body: unknown) =>
      route.fulfill({ status, headers: cors, contentType: "application/json", body: JSON.stringify(body) });
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    if (method === "PATCH" && url.pathname === `/contacts/${pessoa.id}`) {
      const input = request.postDataJSON() as UpdateContactInput;
      if (input.aptoLider && pessoa.semInteresse) {
        return responder(422, { detail: "Pessoa fora da igreja não pode ser apta a liderar" });
      }
      gravacoes.push(input);
      Object.assign(pessoa, input);
      return responder(200, pessoa);
    }
    if (method !== "GET") return route.fallback();
    switch (url.pathname) {
      case "/contacts": return responder(200, lista([pessoa]));
      case `/contacts/${pessoa.id}`: return responder(200, pessoa);
      case "/contacts/lookup":
        return responder(200, lista(url.searchParams.get("view") === "aptos" && !pessoa.aptoLider ? [] : [pessoa]));
      case `/enviar/pessoas/${pessoa.id}/avaliacoes`:
        return responder(200, detalheV1Sintetico({
          indicacao_administrativa: { apto_lider: pessoa.aptoLider, prova_formacao: false, quem_altera: "admin" },
        }));
      case "/cells": return responder(200, lista([CELULA]));
      case `/cells/${CELULA.id}/membros`: return responder(200, []);
      case "/team":
        return responder(200, lista([{
          usuarioId: "reencontro-usuario", nome: pessoa.nome, email: "paula@example.test", status: "ativo",
          papeis: ["membro"], pessoaId: pessoa.id, pessoaVinculo: "ativa",
        }]));
      case "/cell-central/pending-reports": return responder(200, { items: [], page: 1, page_size: 8 });
      case "/cell-central/health": return responder(200, { cells: [] });
      case "/cell-requests": case "/cell-materials": return responder(200, lista([]));
      case "/multiplicacoes": return responder(200, { pendentes: [], registradas: [] });
      default: return route.fallback();
    }
  });
  return { pessoa, gravacoes };
}

const quadro = (page: Page) => page.getByRole("region", { name: "Reencontro", exact: true });
const avaliacao = (page: Page) => page.getByRole("region", { name: "Avaliação de aptidão à liderança", exact: true });

async function abrirFicha(page: Page) {
  await page.goto("/gestao#contatos");
  await page.reload();
  await page.getByRole("button", { name: "Abrir pessoa: Paula Laboratório", exact: true }).click();
  await expect(quadro(page)).toBeVisible();
}

/** Abre a célula sem líder na Central e devolve as opções que a busca de líder mostra. */
async function lideresNaCentral(page: Page) {
  await page.goto("/#central-celula");
  await page.reload();
  await page.getByRole("tab", { name: "Gerenciar células", exact: true }).click();
  await page.locator(".cc-cell-row").filter({ hasText: CELULA.nome }).click();
  await page.getByRole("button", { name: "Editar célula", exact: true }).click();
  const dialogo = page.getByRole("dialog", { name: "Editar célula", exact: true });
  await expect(dialogo.getByLabel("Buscar líder apto", { exact: true })).toBeVisible();
  return dialogo;
}

test.beforeEach(async ({ request }) => resetHarness(request));

for (const width of [390, 1280]) {
  test(`marcar o Reencontro põe a pessoa na escolha de líder e desmarcar tira, em ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const safety = await armBrowserSafety(page);
    await loginThroughUi(page);
    const { gravacoes } = await servidor(page);

    // Sem a marca: a Central não oferece ninguém.
    let celula = await lideresNaCentral(page);
    await expect(celula.getByText("Nenhum resultado encontrado.", { exact: true })).toBeVisible();

    await abrirFicha(page);
    await expect(quadro(page)).toContainText("Não marcado");
    await expect(avaliacao(page)).toContainText("Reencontro: não marcado");
    await expect(avaliacao(page)).toContainText("Sem indicação administrativa");
    const marcar = quadro(page).getByRole("button", { name: "Marcar Reencontro", exact: true });
    if (width === 390) expect((await marcar.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const axe = await new AxeBuilder({ page }).include("#people-detail").analyze();
    expect(axe.violations).toEqual([]);

    // Pergunta antes; o teclado também desiste, e o foco volta ao botão.
    await marcar.click();
    const dialogo = page.getByRole("dialog", { name: "Marcar Reencontro", exact: true });
    await expect(dialogo).toContainText("Paula Laboratório fez o Reencontro?");
    expect((await new AxeBuilder({ page }).include(".ds-dialog").analyze()).violations).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(dialogo).toBeHidden();
    await expect(marcar).toBeFocused();
    expect(gravacoes).toEqual([]);

    await marcar.click();
    await dialogo.getByRole("button", { name: "Marcar", exact: true }).click();
    await expect(page.locator(".toast.ok")).toHaveText("Reencontro de Paula Laboratório marcado.");
    // A avaliação, logo abaixo, relê a marca sem precisar recarregar a página e diz o mesmo que o quadro.
    await expect(avaliacao(page)).toContainText("Reencontro: marcado pelo administrador");
    await expect(avaliacao(page)).toContainText("Indicação administrativa: sim (não comprova formação)");
    expect(gravacoes).toEqual([{ aptoLider: true }]);

    // Depois de recarregar, a marca continua e a pessoa pode ser escolhida.
    await abrirFicha(page);
    await expect(quadro(page).getByText("Marcado", { exact: true })).toBeVisible();
    celula = await lideresNaCentral(page);
    await expect(celula.getByRole("button", { name: "Paula Laboratório", exact: true })).toBeEnabled();

    await abrirFicha(page);
    await quadro(page).getByRole("button", { name: "Desmarcar Reencontro", exact: true }).click();
    await page.getByRole("dialog", { name: "Desmarcar Reencontro", exact: true })
      .getByRole("button", { name: "Desmarcar", exact: true }).click();
    await expect(quadro(page).getByText("Não marcado", { exact: true })).toBeVisible();
    await expect(avaliacao(page)).toContainText("Reencontro: não marcado");
    expect(gravacoes).toEqual([{ aptoLider: true }, { aptoLider: false }]);

    celula = await lideresNaCentral(page);
    await expect(celula.getByText("Nenhum resultado encontrado.", { exact: true })).toBeVisible();
    expectCleanBrowser(safety);
  });
}

test("servidor recusa a marca: o motivo aparece no diálogo e a ficha não muda", async ({ page }) => {
  const safety = await armBrowserSafety(page);
  await loginThroughUi(page);
  const { pessoa, gravacoes } = await servidor(page);
  await abrirFicha(page);
  // Outra pessoa da equipe tirou Paula da igreja depois que esta ficha abriu.
  pessoa.semInteresse = true;
  await quadro(page).getByRole("button", { name: "Marcar Reencontro", exact: true }).click();
  const dialogo = page.getByRole("dialog", { name: "Marcar Reencontro", exact: true });
  await dialogo.getByRole("button", { name: "Marcar", exact: true }).click();
  await expect(dialogo.getByRole("alert")).toHaveText("Pessoa fora da igreja não pode ser apta a liderar");
  await dialogo.getByRole("button", { name: "Cancelar", exact: true }).click();
  await expect(quadro(page)).toContainText("Não marcado");
  expect(gravacoes).toEqual([]);

  const expected422 = /^Failed to load resource: the server responded with a status of 422\b/;
  expect(safety.consoleErrors.filter((message) => expected422.test(message))).toHaveLength(1);
  expectCleanBrowser({
    ...safety,
    consoleErrors: safety.consoleErrors.filter((message) => !expected422.test(message)),
  });
});
