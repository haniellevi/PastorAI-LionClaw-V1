import { expect, test, type Page } from "@playwright/test";
import { API_URL, APP_URL, armBrowserSafety, loginThroughUi, resetHarness } from "./support/helpers";

const contact = {
  id: "pessoa-laboratorio", nome: "Pessoa Laboratório", telefone: "5500" + "0".repeat(9),
  tipo: "visitante", etapa: "ganhar", presencasCelula: 0, celulaId: null, arquivada: false,
};
const cell = { id: "celula-a", nome: "Célula Laboratório A", ativo: true, liderId: "lider-a" };
const actual = { ...cell, id: "celula-b", nome: "Célula Laboratório B" };
const cors = {
  "Access-Control-Allow-Origin": APP_URL,
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const paged = <T,>(items: T[]) => ({ items, page: 1, pageSize: 50, total: items.length });

async function simulateLink(page: Page, mode: "conflict" | "ok" | "denied") {
  let detailReads = 0;
  let detailAvailable = false;
  const writes: { path: string; body: unknown }[] = [];
  const queueItem = {
    id: "fila-laboratorio", tipo: "conectar_celula", titulo: "Pessoa Laboratório",
    status: "pendente", pessoaId: contact.id, responsavelId: null, prioridade: 1,
    canMessage: false, prazo: "2099-01-01T00:00:00Z",
  };
  const loginMarker = {
    ...queueItem, id: "fila-login", tipo: "visitante", titulo: "Acompanhar visitante E2E", pessoaId: null,
  };
  await page.route(`${API_URL}/**`, async route => {
    const request = route.request();
    const method = request.method();
    const pathname = new URL(request.url()).pathname;
    if (method === "OPTIONS") {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    const json = async (status: number, body: unknown) => route.fulfill({ status, headers: cors, json: body });
    if (method === "POST" && pathname === `/contacts/${contact.id}/cell`) {
      writes.push({ path: pathname, body: request.postDataJSON() });
      if (mode === "ok") return json(200, { ...contact, celulaId: cell.id });
      if (mode === "denied") return json(403, { detail: "Recusa fictícia do servidor" });
      return json(409, { detail: { error: "cell_link_changed", message: "O vínculo com a célula mudou. Atualize a ficha antes de continuar." } });
    }
    if (method === "GET") {
      if (pathname === "/contacts") return json(200, paged([contact]));
      if (pathname === `/contacts/${contact.id}`) {
        detailReads += 1;
        if (!detailAvailable) return json(503, { detail: "Falha fictícia na leitura" });
        return json(200, { ...contact, celulaId: actual.id, celulaNome: actual.nome });
      }
      if (pathname === "/work-queue") return json(200, paged([queueItem, loginMarker]));
      if (pathname === "/cells" || pathname === "/cells/lookup") return json(200, paged([cell, actual]));
    }
    await route.fallback();
  });
  return {
    writes,
    detailReads: () => detailReads,
    allowDetail: () => { detailAvailable = true; },
  };
}

async function openLink(page: Page, screen: "Pessoas" | "Hoje") {
  if (screen === "Pessoas") {
    await page.goto("/gestao#contatos");
    await page.getByRole("button", { name: `Abrir pessoa: ${contact.nome}`, exact: true }).click({ timeout: 6000 });
    await page.getByRole("button", { name: "Vincular célula", exact: true }).click({ timeout: 6000 });
  } else {
    await page.goto("/#dashboard");
    await page.getByRole("button", { name: `Conectar à célula: ${contact.nome}`, exact: true }).click({ timeout: 6000 });
  }
  return page.getByRole("dialog", { name: "Conectar à célula", exact: true });
}

for (const screen of ["Pessoas", "Hoje"] as const) {
  for (const width of [390, 1280]) {
    test(`${screen} descarta a seleção em 409 e confere só por GET em ${width}px`, async ({ page, request }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      const safety = await armBrowserSafety(page);
      await resetHarness(request);
      const fixture = await simulateLink(page, "conflict");
      await loginThroughUi(page);
      const picker = await openLink(page, screen);
      await picker.getByRole("button", { name: /^Célula Laboratório A/ }).click();
      if (screen === "Pessoas") await picker.getByRole("button", { name: "Confirmar vínculo", exact: true }).click({ timeout: 6000 });

      await expect(picker.getByText("O vínculo desta pessoa mudou.", { exact: false })).toBeVisible({ timeout: 2500 });
      await expect(picker).not.toContainText("O vínculo com a célula mudou. Atualize a ficha antes de continuar.");
      await expect(picker.getByRole("button", { name: "Confirmar vínculo", exact: true })).toHaveCount(0);
      await expect(picker.getByRole("button", { name: /^Célula Laboratório A/ })).toHaveCount(0);
      await expect(picker).toContainText("Transferir em Gerenciar células");
      expect(fixture.detailReads()).toBe(0);

      await picker.getByRole("button", { name: "Conferir vínculo atual" }).click();
      await expect(picker).toContainText("Não foi possível conferir o vínculo atual.");
      fixture.allowDetail();
      await picker.getByRole("button", { name: "Conferir vínculo atual" }).click();
      await expect(picker).toContainText("Vínculo atual: Célula Laboratório B");
      expect(fixture.detailReads()).toBe(2);
      expect(fixture.writes).toEqual([{ path: `/contacts/${contact.id}/cell`, body: { celulaId: cell.id } }]);
      await page.screenshot({ path: testInfo.outputPath(`conflito-${screen}-${width}.png`) });
      if (screen === "Pessoas") {
        await picker.getByRole("button", { name: "Fechar", exact: true }).click();
        const detail = page.locator("#people-detail");
        await expect(detail.getByText(actual.nome, { exact: true })).toBeVisible({ timeout: 3500 });
        await expect(detail).not.toContainText("Nenhuma célula vinculada");
        await expect(detail.getByRole("button", { name: "Vincular célula", exact: true })).toHaveCount(0);
        expect(fixture.detailReads()).toBe(2);
        expect(fixture.writes).toHaveLength(1);
        await page.screenshot({ path: testInfo.outputPath(`ficha-apos-conferencia-${width}.png`) });
      }
      expect(safety.externalRequests).toEqual([]);
      expect(safety.pageErrors).toEqual([]);
    });
  }
}

for (const mode of ["ok", "denied"] as const) {
  test(`Hoje preserva resposta ${mode === "ok" ? "200" : "403"} do primeiro vínculo`, async ({ page, request }) => {
    const safety = await armBrowserSafety(page);
    await resetHarness(request);
    const fixture = await simulateLink(page, mode);
    await loginThroughUi(page);
    const picker = await openLink(page, "Hoje");
    await picker.getByRole("button", { name: /^Célula Laboratório A/ }).click();
    if (mode === "ok") {
      await expect(picker).toBeHidden();
      await expect(page.getByText("Conectado à célula.", { exact: true })).toBeVisible();
    } else {
      await expect(picker.getByRole("button", { name: /^Célula Laboratório A/ })).toBeEnabled();
      await expect(page.getByText("Você não tem permissão para concluir este vínculo por aqui.", { exact: true })).toBeVisible({ timeout: 2500 });
      await expect(picker.getByText("Conferir vínculo atual", { exact: true })).toHaveCount(0);
    }
    expect(fixture.detailReads()).toBe(0);
    expect(fixture.writes).toHaveLength(1);
    expect(safety.externalRequests).toEqual([]);
    expect(safety.pageErrors).toEqual([]);
  });
}
