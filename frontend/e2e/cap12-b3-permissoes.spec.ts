import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";

import { HIDDEN_FEATURES } from "../src/lib/hidden-features";
import {
  CENTRAL_ONLY,
  INBOX_ROLES,
  type PermissionMatrix,
} from "../src/lib/permissions";
import { ROLE_DEFS, type Role } from "../src/lib/roles";
import {
  API_URL,
  APP_URL,
  armBrowserSafety,
  expectCleanBrowser,
  loginThroughUi,
  resetHarness,
} from "./support/helpers";

type MatrixRole = Exclude<Role, "admin">;
type ActorKey =
  | "admin"
  | "op_membro"
  | "mult_celula"
  | "mult_membro"
  | "g12_celula";

const cors = {
  "Access-Control-Allow-Origin": APP_URL,
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
};

/** Espelho exato de DEFAULT_PERMISSIONS em backend/app/domain/permissions.py (73a7101c). */
const BACKEND_DEFAULT_PERMISSIONS: Record<MatrixRole, readonly string[]> = {
  pastor: [
    "dashboard",
    "inbox",
    "ganhar",
    "consolidar",
    "consol-individual",
    "universidade-vida",
    "capacitacao",
    "g12",
    "central-celula",
    "enviar",
    "calendario",
    "celulas",
    "relatorios",
  ],
  lider_g12: [
    "dashboard",
    "inbox",
    "ganhar",
    "consolidar",
    "consol-individual",
    "universidade-vida",
    "capacitacao",
    "g12",
    "minha-celula",
    "enviar",
    "calendario",
    "celulas",
  ],
  lider_consol: [
    "dashboard",
    "inbox",
    "ganhar",
    "consolidar",
    "consol-individual",
    "universidade-vida",
    "calendario",
  ],
  lider_celula: [
    "dashboard",
    "inbox",
    "ganhar",
    "minha-celula",
    "capacitacao",
    "calendario",
    "celulas",
  ],
  lider_mult: [
    "dashboard",
    "g12",
    "minha-celula",
    "enviar",
    "calendario",
    "celulas",
  ],
  operador: ["dashboard", "inbox", "ganhar", "celulas"],
  membro: ["dashboard", "minha-celula", "calendario"],
};

function createBackendB3Contract() {
  let matrix: PermissionMatrix = Object.fromEntries(
    Object.entries(BACKEND_DEFAULT_PERMISSIONS).map(([role, screens]) => [role, [...screens]]),
  ) as PermissionMatrix;
  let currentActorKey: ActorKey = "admin";
  let injectLegacyMembroInboxOnGet = false;
  let legacyUnfilteredActorMatrix = false;
  let forceNextPutError = false;
  let forceServerStripOnNextPut = false;
  const putPayloads: PermissionMatrix[] = [];
  const conversationCalls: string[] = [];

  const actors: Record<ActorKey, { roles: Role[]; nome: string }> = {
    admin: { roles: ["admin", "pastor"], nome: "Admin Sintético" },
    op_membro: { roles: ["operador", "membro"], nome: "Operador+Membro Sintético" },
    mult_celula: { roles: ["lider_mult", "lider_celula"], nome: "Mult+Célula Sintético" },
    mult_membro: { roles: ["lider_mult", "membro"], nome: "Mult+Membro Sintético" },
    g12_celula: { roles: ["lider_g12", "lider_celula"], nome: "G12+Célula Sintético" },
  };

  function effectiveForRole(role: MatrixRole, source: PermissionMatrix): string[] {
    const base = new Set(source[role] ?? []);
    base.add("dashboard");
    base.delete("comunicados");
    base.delete("contatos");
    if (role !== "pastor") {
      for (const s of CENTRAL_ONLY) base.delete(s);
    }
    if (!INBOX_ROLES.includes(role as (typeof INBOX_ROLES)[number])) {
      base.delete("inbox");
    }
    return Array.from(base);
  }

  function effectiveMatrix(source: PermissionMatrix): PermissionMatrix {
    const out: PermissionMatrix = {};
    for (const role of Object.keys(BACKEND_DEFAULT_PERMISSIONS) as MatrixRole[]) {
      out[role] = effectiveForRole(role, source);
    }
    return out;
  }

  function actorBootstrapMatrix(): PermissionMatrix {
    const out = effectiveMatrix(matrix);
    if (legacyUnfilteredActorMatrix) {
      out.membro = [...(out.membro ?? []), "inbox"];
      out.lider_mult = [...(out.lider_mult ?? []), "inbox"];
    }
    return out;
  }

  return {
    setActor(actor: ActorKey) {
      currentActorKey = actor;
    },
    enableLegacyMembroOnGet(enabled = true) {
      injectLegacyMembroInboxOnGet = enabled;
    },
    enableLegacyUnfilteredActorMatrix(enabled = true) {
      legacyUnfilteredActorMatrix = enabled;
    },
    failNextPut() {
      forceNextPutError = true;
    },
    stripOperadorInboxOnNextPut() {
      forceServerStripOnNextPut = true;
    },
    putPayloads,
    conversationCalls,
    async attach(page: Page) {
      await page.route(`${API_URL}/**`, async (route: Route) => {
        const request = route.request();
        const url = new URL(request.url());
        const method = request.method();

        if (method === "OPTIONS") {
          await route.fulfill({ status: 204, headers: cors });
          return;
        }

        if (url.pathname === "/auth/me" || url.pathname === "/auth/bootstrap") {
          const actor = actors[currentActorKey];
          const me = {
            appUserId: "00000000-0000-4000-8000-000000000001",
            churchId: "00000000-0000-4000-8000-000000000002",
            email: `${currentActorKey}.c17@example.test`,
            nome: actor.nome,
            chatNome: actor.nome,
            roles: actor.roles,
            isOwner: actor.roles.includes("admin"),
            igrejaNome: "Igreja Laboratório",
            igrejaLogoUrl: null,
          };
          await route.fulfill({
            status: 200,
            headers: cors,
            contentType: "application/json",
            body: JSON.stringify(
              url.pathname === "/auth/bootstrap"
                ? { user: me, permissions: { matriz: actorBootstrapMatrix() } }
                : me,
            ),
          });
          return;
        }

        if (url.pathname === "/roles/permissions") {
          if (method === "GET") {
            const payload = effectiveMatrix(matrix);
            if (injectLegacyMembroInboxOnGet) {
              injectLegacyMembroInboxOnGet = false;
              payload.membro = [...(payload.membro ?? []), "inbox"];
              payload.lider_mult = [...(payload.lider_mult ?? []), "inbox"];
            }
            await route.fulfill({
              status: 200,
              headers: cors,
              contentType: "application/json",
              body: JSON.stringify({ matriz: payload }),
            });
            return;
          }
          if (method === "PUT") {
            if (forceNextPutError) {
              forceNextPutError = false;
              await route.fulfill({
                status: 500,
                headers: cors,
                contentType: "application/json",
                body: JSON.stringify({ detail: "Erro simulado ao salvar matriz." }),
              });
              return;
            }
            const body = request.postDataJSON() as { matriz: PermissionMatrix };
            putPayloads.push(body.matriz);
            const next = effectiveMatrix(body.matriz);
            if (forceServerStripOnNextPut) {
              forceServerStripOnNextPut = false;
              next.operador = (next.operador ?? []).filter((s) => s !== "inbox");
            }
            matrix = next;
            await route.fulfill({
              status: 200,
              headers: cors,
              contentType: "application/json",
              body: JSON.stringify({ matriz: matrix }),
            });
            return;
          }
        }

        if (url.pathname === "/cells/me/led-today") {
          await route.fulfill({
            status: 200,
            headers: cors,
            contentType: "application/json",
            body: JSON.stringify({ cells: [], meeting: null }),
          });
          return;
        }

        if (url.pathname === "/cells/me/leading") {
          await route.fulfill({
            status: 200,
            headers: cors,
            contentType: "application/json",
            body: JSON.stringify([]),
          });
          return;
        }

        if (url.pathname === "/cells/me/next-meeting") {
          await route.fulfill({
            status: 200,
            headers: cors,
            contentType: "application/json",
            body: JSON.stringify({ meeting: null }),
          });
          return;
        }

        if (url.pathname === "/cells/me/notices") {
          await route.fulfill({
            status: 200,
            headers: cors,
            contentType: "application/json",
            body: JSON.stringify([]),
          });
          return;
        }

        if (url.pathname.startsWith("/conversations")) {
          conversationCalls.push(`${method} ${url.pathname}`);
          await route.fulfill({
            status: 200,
            headers: cors,
            contentType: "application/json",
            body: JSON.stringify({ items: [], page: 1, pageSize: 100, total: 0 }),
          });
          return;
        }

        await route.continue();
      });
    },
  };
}

test.beforeEach(async ({ request }) => {
  await resetHarness(request);
});

test("CAP12 B3 (A1-A7): #permissoes trava não elegíveis sem checkbox, persiste remoção/reconcessão e trata erros", async ({
  page,
}) => {
  const safety = await armBrowserSafety(page);
  const contract = createBackendB3Contract();
  contract.enableLegacyMembroOnGet();
  await contract.attach(page);

  await loginThroughUi(page);
  await page.goto("/gestao/#permissoes");
  await expect(
    page.getByRole("heading", { name: "Permissões por papel", exact: true }),
  ).toBeVisible();

  // A2: Desktop — membro/lider_mult NÃO possuem checkbox de Conversas; motivo visível e legível por leitor.
  await expect(
    page.locator(".perm-desktop").getByText("Restrito aos papéis de atendimento", { exact: true }),
  ).toBeVisible();
  await expect(page.locator(".perm-desktop").getByText("Indisponível").first()).toBeVisible();
  for (const role of ["lider_mult", "membro"] as const) {
    await expect(
      page.getByRole("checkbox", {
        name: `${ROLE_DEFS[role].label} vê Conversas`,
        exact: true,
      }),
    ).toHaveCount(0);
  }
  await expect(page.getByRole("button", { name: "Salvar permissões", exact: true })).toBeDisabled();

  // A2: Mobile 390px — também sem checkbox e com motivo visível.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#permission-role").selectOption("membro");
  await expect(
    page.locator(".perm-mobile").getByText("Restrito aos papéis de atendimento", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("checkbox", { name: "Membro vê Conversas", exact: true }),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 800 });

  // A7: Auditoria WCAG 2.1 A/AA na tela #permissoes
  const axe = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(axe.violations).toEqual([]);

  // A3: Todos os 5 papéis elegíveis possuem checkbox habilitado.
  for (const role of INBOX_ROLES) {
    const cb = page.getByRole("checkbox", {
      name: `${ROLE_DEFS[role].label} vê Conversas`,
      exact: true,
    });
    await expect(cb).toBeEnabled();
    await expect(cb).toBeChecked();
  }

  // Erro no save preserva rascunho e anuncia com role="alert" sem toast de sucesso falso.
  const opInbox = page.getByRole("checkbox", { name: "Operador vê Conversas", exact: true });
  const celulaInbox = page.getByRole("checkbox", {
    name: "Líder de Célula vê Conversas",
    exact: true,
  });
  await opInbox.uncheck();
  await celulaInbox.uncheck();
  contract.failNextPut();
  await page.getByRole("button", { name: "Salvar permissões", exact: true }).click();
  const errToast = page.locator('.toast.err[role="alert"]');
  await expect(errToast).toContainText("Erro simulado ao salvar matriz.");
  await expect(page.locator(".toast.ok")).toHaveCount(0);
  await expect(opInbox).not.toBeChecked();
  await expect(celulaInbox).not.toBeChecked();

  // A1/A3/A4: Salvar remoção de operador e lider_celula; PUT nunca envia inbox para membro/lider_mult e preserva celulas/relatorios.
  await page.getByRole("button", { name: "Salvar permissões", exact: true }).click();
  await expect(page.locator(".toast.ok")).toContainText("Permissões salvas — menu atualizado.");
  const firstPut = contract.putPayloads.at(-1)!;
  expect(firstPut.operador).not.toContain("inbox");
  expect(firstPut.lider_celula).not.toContain("inbox");
  expect(firstPut.membro).not.toContain("inbox");
  expect(firstPut.lider_mult).not.toContain("inbox");
  expect(firstPut.pastor).toEqual(expect.arrayContaining(["celulas", "relatorios"]));

  // Reload confirma persistência
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(opInbox).not.toBeChecked();
  await expect(celulaInbox).not.toBeChecked();

  // Reconceder Conversas ao Operador
  await opInbox.check();
  await page.getByRole("button", { name: "Salvar permissões", exact: true }).click();
  await expect(page.locator(".toast.ok")).toContainText("Permissões salvas — menu atualizado.");
  expect(contract.putPayloads.at(-1)?.operador).toContain("inbox");

  // Resposta divergente do servidor ajusta a UI sem toast enganoso de sucesso.
  const opGanhar = page.getByRole("checkbox", { name: "Operador vê Ganhar", exact: true });
  await opGanhar.uncheck();
  contract.stripOperadorInboxOnNextPut();
  await page.getByRole("button", { name: "Salvar permissões", exact: true }).click();
  await expect(page.locator('.toast.err[role="alert"]')).toContainText("foram ignoradas");
  await expect(page.locator('.toast.err[role="alert"]')).toContainText("ajustou a matriz");
  await expect(page.locator(".toast.ok")).toHaveCount(0);
  await expect(opInbox).not.toBeChecked();

  expect(safety.externalRequests, "requisições externas bloqueadas").toEqual([]);
  expect(safety.pageErrors, "erros JavaScript não tratados").toEqual([]);
  const expected500 = /^Failed to load resource: the server responded with a status of 500\b/;
  expect(safety.consoleErrors.filter((msg) => !expected500.test(msg))).toEqual([]);
});

test("abas escondidas não aparecem em Permissões, e salvar outra coisa mantém o que estava gravado para elas", async ({ page }) => {
  test.skip(!HIDDEN_FEATURES.universidadeVida || !HIDDEN_FEATURES.capacitacaoDestino, "Uma das abas voltou ao painel.");
  const safety = await armBrowserSafety(page);
  const contract = createBackendB3Contract();
  await contract.attach(page);
  await loginThroughUi(page);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/gestao/#permissoes");
    await expect(page.getByRole("heading", { name: "Permissões por papel", exact: true })).toBeVisible();
    await expect(page.getByRole("checkbox", { name: /vê (UV|Capacitação)$/, includeHidden: true })).toHaveCount(0);
  }

  const ganhar = page.getByRole("checkbox", { name: "Pastor vê Ganhar", exact: true });
  await ganhar.uncheck();
  await page.getByRole("button", { name: "Salvar permissões", exact: true }).click();
  await expect(page.locator(".toast.ok")).toContainText("Permissões salvas");
  const enviada = contract.putPayloads.at(-1)!;
  expect(enviada.pastor).not.toContain("ganhar");
  const soAbas = (telas: readonly string[] = []) => telas.filter((tela) => ["universidade-vida", "capacitacao"].includes(tela)).sort();
  for (const role of Object.keys(BACKEND_DEFAULT_PERMISSIONS) as MatrixRole[]) {
    expect(soAbas(enviada[role]), role).toEqual(soAbas(BACKEND_DEFAULT_PERMISSIONS[role]));
  }
  expectCleanBrowser(safety);
});

test("CAP12 B3 multipapel (M1/M2/M4/M5/M6/M8) respeita filtro por papel sem ampliar acesso", async ({
  page,
}) => {
  const safety = await armBrowserSafety(page);
  const contract = createBackendB3Contract();
  contract.enableLegacyUnfilteredActorMatrix(true);
  await contract.attach(page);

  await loginThroughUi(page);

  // M1: operador + membro (default) -> vê Conversas
  contract.setActor("op_membro");
  await page.goto("/#dashboard");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(
    page.locator("nav[aria-label='Menu principal'] [aria-label='Conversas']"),
  ).toBeVisible();

  // M2: lider_mult + lider_celula (default) -> vê Conversas (via lider_celula)
  contract.setActor("mult_celula");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(
    page.locator("nav[aria-label='Menu principal'] [aria-label='Conversas']"),
  ).toBeVisible();

  // M4: lider_mult + membro (mesmo com matriz legada não filtrada) -> NÃO vê Conversas e /#inbox -> /#dashboard sem chamar /conversations
  contract.setActor("mult_membro");
  const callsBeforeM4 = contract.conversationCalls.length;
  await page.goto("/#inbox");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect.poll(() => new URL(page.url()).hash).toBe("#dashboard");
  await expect(
    page.locator("nav[aria-label='Menu principal'] [aria-label='Conversas']"),
  ).toHaveCount(0);
  expect(contract.conversationCalls.slice(callsBeforeM4)).toEqual([]);

  // Admin remove inbox de operador e de lider_celula
  contract.setActor("admin");
  await page.goto("/gestao/#permissoes");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("checkbox", { name: "Operador vê Conversas", exact: true }).uncheck();
  await page.getByRole("checkbox", { name: "Líder de Célula vê Conversas", exact: true }).uncheck();
  await page.getByRole("button", { name: "Salvar permissões", exact: true }).click();
  await expect(page.locator(".toast.ok")).toContainText("Permissões salvas");

  // M5: operador + membro sem inbox no operador (mesmo com legado membro+inbox) -> NÃO pega carona
  contract.setActor("op_membro");
  const callsBeforeM5 = contract.conversationCalls.length;
  await page.goto("/#inbox");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect.poll(() => new URL(page.url()).hash).toBe("#dashboard");
  await expect(
    page.locator("nav[aria-label='Menu principal'] [aria-label='Conversas']"),
  ).toHaveCount(0);
  expect(contract.conversationCalls.slice(callsBeforeM5)).toEqual([]);

  // M6: lider_g12 + lider_celula (com inbox removida só de lider_celula) -> mantém Conversas via lider_g12
  contract.setActor("g12_celula");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(
    page.locator("nav[aria-label='Menu principal'] [aria-label='Conversas']"),
  ).toBeVisible();

  // M8: admin + membro -> mantém acesso implícito
  contract.setActor("admin");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(
    page.locator("nav[aria-label='Menu principal'] [aria-label='Conversas']"),
  ).toBeVisible();

  expectCleanBrowser(safety);
});
