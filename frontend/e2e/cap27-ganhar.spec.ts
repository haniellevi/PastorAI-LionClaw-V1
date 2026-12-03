import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Route } from "@playwright/test";

import type { Contact } from "@/lib/contacts-api";

import {
  API_URL,
  APP_URL,
  armBrowserSafety,
  expectCleanBrowser,
  LOCAL_TOKEN,
  loginThroughUi,
  resetHarness,
} from "./support/helpers";

const cors = {
  "Access-Control-Allow-Origin": APP_URL,
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
};

async function json(route: Route, status: number, body: unknown) {
  await route.fulfill({
    status,
    headers: cors,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function buildCap27Dataset(): Contact[] {
  const novos: Contact[] = Array.from({ length: 130 }, (_, index) => {
    const seq = index + 1;
    const isTargetBeyond200 = seq === 125;
    return {
      id: `cap27-new-${seq}`,
      nome: isTargetBeyond200 ? "Contato Além 200" : `Novo Contato Sintético ${seq}`,
      telefone: `55000001${String(seq).padStart(5, "0")}`,
      email: isTargetBeyond200 ? "alem200@example.test" : `novo${seq}@example.test`,
      genero: null,
      tipo: "contato",
      etapa: "ganhar",
      subetapa: "novo_contato",
      acompanhamento: null,
      semInteresse: false,
      semInteresseMotivo: null,
      presencasCelula: 0,
      aceitouJesus: false,
      celulaId: null,
      liderId: null,
      aptoLider: false,
      liderDeCelula: false,
    };
  });

  const visitantes: Contact[] = Array.from({ length: 105 }, (_, index) => {
    const seq = index + 1;
    const isWildcardTarget = seq === 95;
    const hasCell = seq <= 40;
    const hasDecision = seq <= 22;
    return {
      id: `cap27-vis-${seq}`,
      nome: isWildcardTarget ? "Visitante 100% Alvo" : `Visitante Sintético ${seq}`,
      telefone: `55000002${String(seq).padStart(5, "0")}`,
      email: `vis${seq}@example.test`,
      genero: null,
      tipo: "visitante",
      etapa: "ganhar",
      subetapa: "visitante",
      acompanhamento: null,
      semInteresse: false,
      semInteresseMotivo: null,
      presencasCelula: seq % 4,
      aceitouJesus: hasDecision,
      celulaId: hasCell ? "00000000-0000-4000-8000-000000000020" : null,
      liderId: null,
      aptoLider: false,
      liderDeCelula: false,
    };
  });

  return [...novos, ...visitantes];
}

function matchesSearch(c: Contact, q: string): boolean {
  const needle = q.trim().toLocaleLowerCase("pt-BR");
  if (!needle) return true;
  return [c.nome, c.telefone, c.email ?? ""].some((field) =>
    field.toLocaleLowerCase("pt-BR").includes(needle),
  );
}

function isNewContact(c: Contact): boolean {
  if (c.subetapa === "novo_contato") return true;
  if (c.subetapa === "visitante") return false;
  return (c.presencasCelula ?? 0) <= 0;
}

test.beforeEach(async ({ request }) => {
  await resetHarness(request);
});

test("CAP-27: Ganhar pagina >200, busca q no servidor, summary, loading/erro e WCAG AA", async ({
  page,
}) => {
  const safety = await armBrowserSafety(page);
  const dataset = buildCap27Dataset();
  const pipelineCalls: Array<{
    etapa: string | null;
    group: string | null;
    page: string | null;
    pageSize: string | null;
    q: string | null;
  }> = [];
  const summaryCalls: Array<{ etapa: string | null; q: string | null }> = [];
  let failNextVisitantes = false;

  await page.route(`${API_URL}/pipeline**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    if (request.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }

    if (request.method() === "GET" && pathname === "/pipeline/summary") {
      const etapa = url.searchParams.get("etapa");
      const q = url.searchParams.get("q") ?? "";
      summaryCalls.push({ etapa, q: url.searchParams.get("q") });
      const matching = dataset.filter(
        (c) => !c.semInteresse && matchesSearch(c, q),
      );
      const novosContatos = matching.filter(isNewContact).length;
      const visitantes = matching.filter((c) => !isNewContact(c));
      await json(route, 200, {
        total: matching.length,
        novosContatos,
        visitantesSemCelula: visitantes.filter((c) => !c.celulaId).length,
        visitantesComDecisao: visitantes.filter((c) => c.aceitouJesus).length,
      });
      return;
    }

    if (request.method() === "GET" && pathname === "/pipeline") {
      const etapa = url.searchParams.get("etapa");
      const group = url.searchParams.get("group");
      const pageNumber = Math.max(1, Number(url.searchParams.get("page") ?? 1));
      const pageSize = Math.min(200, Math.max(1, Number(url.searchParams.get("pageSize") ?? 50)));
      const q = url.searchParams.get("q") ?? "";

      pipelineCalls.push({
        etapa,
        group,
        page: url.searchParams.get("page"),
        pageSize: url.searchParams.get("pageSize"),
        q: url.searchParams.get("q"),
      });

      if (failNextVisitantes && group === "visitantes") {
        failNextVisitantes = false;
        await json(route, 500, { detail: "Erro sintético ao carregar visitantes." });
        return;
      }

      let filtered = dataset.filter((c) => !c.semInteresse && matchesSearch(c, q));
      if (group === "novos-contatos") {
        filtered = filtered.filter(isNewContact);
      } else if (group === "visitantes") {
        filtered = filtered.filter((c) => !isNewContact(c));
      }

      await json(route, 200, {
        items: filtered.slice((pageNumber - 1) * pageSize, pageNumber * pageSize),
        page: pageNumber,
        pageSize,
        total: filtered.length,
      });
      return;
    }

    await route.fallback();
  });

  await loginThroughUi(page);
  await page.goto("/#ganhar");

  // 1. Carga inicial com >200 contatos totais e paginação limitada a 50
  await expect(page.getByRole("heading", { name: "Contatos e visitantes", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Novos contatos 130$/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Visitantes 105$/ })).toBeVisible();
  await expect(page.getByText("Mostrando 1–50 de 130. Página 1 de 3.")).toBeVisible();
  await expect(page.getByText("Novo Contato Sintético 1", { exact: true })).toBeVisible();

  // Resumo global além de 200
  const resumo = page.locator("details.people-overview");
  await resumo.locator("summary").click();
  await expect(resumo.locator(".stat").filter({ hasText: "Novos contatos" }).locator(".val")).toHaveText("130");
  await expect(resumo.locator(".stat").filter({ hasText: "Visitantes sem acompanhamento" }).locator(".val")).toHaveText("65");
  await expect(resumo.locator(".stat").filter({ hasText: "Visitantes com decisão" }).locator(".val")).toHaveText("22");
  await expect(resumo.locator(".stat").filter({ hasText: "Base de entrada" }).locator(".val")).toHaveText("235");

  // 2. Paginação estável em >200 registros (página 1 -> 2 -> 3 -> 2)
  await page.getByRole("button", { name: "Próxima página", exact: true }).click();
  await expect(page.getByText("Mostrando 51–100 de 130. Página 2 de 3.")).toBeVisible();
  await expect(page.getByText("Novo Contato Sintético 51", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Próxima página", exact: true }).click();
  await expect(page.getByText("Mostrando 101–130 de 130. Página 3 de 3.")).toBeVisible();
  await expect(page.getByText("Contato Além 200", { exact: true })).toBeVisible();

  // 3. Erro ao trocar para Visitantes (ainda não em cache) oculta dados antigos e retry recupera
  failNextVisitantes = true;
  await page.getByRole("button", { name: /^Visitantes/ }).click();
  const errorBanner = page.locator('.error-banner[role="alert"]');
  await expect(errorBanner).toContainText("Não foi possível carregar a base de entrada.");
  await expect(page.getByText("Contato Além 200", { exact: true })).toHaveCount(0);
  await expect(page.locator(".people-filter-group .num")).toHaveCount(0);
  await expect(page.locator('nav[aria-label="Paginação da base de entrada"]')).toHaveCount(0);

  await page.getByRole("button", { name: "Tentar novamente", exact: true }).click();
  await expect(errorBanner).toHaveCount(0);
  await expect(page.getByText("Mostrando 1–50 de 105. Página 1 de 3.")).toBeVisible();
  await expect(page.getByText("Visitante Sintético 1", { exact: true })).toBeVisible();

  // 4. Busca q no servidor (encontra item além da página 1 e atualiza summary)
  await page.getByRole("button", { name: /^Novos contatos/ }).click();
  await expect(page.getByText("Novo Contato Sintético 1", { exact: true })).toBeVisible();

  const searchBox = page.getByRole("searchbox", { name: "Buscar nome, telefone ou e-mail" });
  await searchBox.fill("Além 200");
  await expect(page.getByText("Contato Além 200", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Novos contatos 1$/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Visitantes 0$/ })).toBeVisible();
  await expect(page.getByText("Mostrando 1–1 de 1. Página 1 de 1.")).toBeVisible();

  // Busca literal com '%' não vaza resultados na aba errada e funciona em Visitantes
  await searchBox.fill("100%");
  await expect(page.getByText("Nenhuma pessoa encontrada para esta busca.")).toBeVisible();
  await page.getByRole("button", { name: /^Visitantes 1$/ }).click();
  await expect(page.getByText("Visitante 100% Alvo", { exact: true })).toBeVisible();

  // Limpar busca restaura contagem global >200
  await page.getByRole("button", { name: "Limpar busca", exact: true }).click();
  await expect(page.getByRole("button", { name: /^Novos contatos 130$/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Visitantes 105$/ })).toBeVisible();

  // 5. Verifica chamadas estritas ao contrato CAP-27 (sempre etapa=ganhar e pageSize=50)
  expect(pipelineCalls.every((call) => call.etapa === "ganhar" && call.pageSize === "50")).toBe(true);
  expect(summaryCalls.every((call) => call.etapa === "ganhar")).toBe(true);
  expect(pipelineCalls.some((call) => call.q === "Além 200" && call.page === "1")).toBe(true);
  expect(summaryCalls.some((call) => call.q === "Além 200")).toBe(true);

  // 6. Acessibilidade WCAG 2.1 A/AA na tela Ganhar
  const axe = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(axe.violations).toEqual([]);

  const expected500 = /^Failed to load resource: the server responded with a status of 500\b/;
  expect(safety.externalRequests).toEqual([]);
  expect(safety.pageErrors).toEqual([]);
  expect(safety.consoleErrors.filter((msg) => !expected500.test(msg))).toEqual([]);
});

test("CAP-27: Ganhar preserva restrições de papel (operador sem vínculo nem avanço)", async ({
  page,
}) => {
  const safety = await armBrowserSafety(page);

  await page.route(`${API_URL}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    if (request.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }

    if (request.method() === "GET" && pathname === "/auth/me") {
      await json(route, 200, {
        appUserId: "00000000-0000-4000-8000-000000000077",
        email: "operador.e2e@example.test",
        nome: "Operador Sintético",
        roles: ["operador"],
        churchId: "00000000-0000-4000-8000-000000000001",
      });
      return;
    }

    if (request.method() === "GET" && pathname === "/roles/permissions") {
      await json(route, 200, {
        matriz: {
          pastor: [],
          lider_g12: [],
          lider_consol: [],
          lider_celula: [],
          lider_mult: [],
          operador: ["dashboard", "inbox", "ganhar"],
          membro: [],
        },
      });
      return;
    }

    if (request.method() === "GET" && pathname === "/pipeline/summary") {
      await json(route, 200, {
        total: 2,
        novosContatos: 1,
        visitantesSemCelula: 1,
        visitantesComDecisao: 1,
      });
      return;
    }

    if (request.method() === "GET" && pathname === "/pipeline") {
      const group = url.searchParams.get("group");
      const items: Contact[] =
        group === "visitantes"
          ? [
              {
                id: "op-vis-1",
                nome: "Visitante Atribuído Operador",
                telefone: "5500000300001",
                email: null,
                genero: null,
                tipo: "visitante",
                etapa: "ganhar",
                subetapa: "visitante",
                acompanhamento: null,
                semInteresse: false,
                semInteresseMotivo: null,
                presencasCelula: 3,
                aceitouJesus: true,
                celulaId: null,
                liderId: null,
                aptoLider: false,
                liderDeCelula: false,
              },
            ]
          : [
              {
                id: "op-new-1",
                nome: "Contato Atribuído Operador",
                telefone: "5500000300002",
                email: null,
                genero: null,
                tipo: "contato",
                etapa: "ganhar",
                subetapa: "novo_contato",
                acompanhamento: null,
                semInteresse: false,
                semInteresseMotivo: null,
                presencasCelula: 0,
                aceitouJesus: false,
                celulaId: null,
                liderId: null,
                aptoLider: false,
                liderDeCelula: false,
              },
            ];
      await json(route, 200, { items, page: 1, pageSize: 50, total: 1 });
      return;
    }

    await route.fallback();
  });

  await page.addInitScript((token) => {
    window.localStorage.setItem("pastorai:token", token);
  }, LOCAL_TOKEN);
  await page.goto("/#ganhar", { waitUntil: "domcontentloaded" });

  await expect(page.getByText("Contato Atribuído Operador", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Vincular célula", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Ver contato", exact: true })).toHaveCount(0);

  await page.getByRole("button", { name: /^Visitantes 1$/ }).click();
  await expect(page.getByText("Visitante Atribuído Operador", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Vincular célula", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Avançar para Consolidar", exact: true })).toHaveCount(0);

  expectCleanBrowser(safety);
});
