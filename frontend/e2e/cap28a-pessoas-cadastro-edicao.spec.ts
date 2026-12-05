import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";

import type { Contact, CreateContactInput, UpdateContactInput } from "@/lib/contacts-api";
import {
  API_URL, APP_URL, armBrowserSafety, attachJson, expectDashboardContextReady, loginThroughUi,
  resetHarness, type BrowserSafety,
} from "./support/helpers";

/**
 * CAP28a — cadastro e edição no painel de Pessoas (#contatos), contra API
 * mockada alinhada ao contrato publicado de backend/app/routers/contacts.py:
 *   POST  /contacts        -> { contact, deduped }   (dedupe por telefone canônico)
 *   PATCH /contacts/{id}   -> Contact (só admin; 409 "Já existe outra pessoa com este telefone")
 * Dados fictícios; nenhum envio, nenhuma origem externa.
 */

const CELL_ID = "00000000-0000-4000-8000-000000000020";
const ACTOR_ID = "00000000-0000-4000-8000-000000000001";
const cors = {
  "Access-Control-Allow-Origin": APP_URL,
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, OPTIONS",
};

function person(index: number, extra: Partial<Contact> = {}): Contact {
  return {
    id: `cap28a-person-${index}`, nome: `Pessoa Cap28a ${index}`,
    telefone: `55000000${String(index).padStart(4, "0")}`, email: null,
    genero: null, tipo: "membro", etapa: "discipular", subetapa: null,
    acompanhamento: null, semInteresse: false, semInteresseMotivo: null,
    presencasCelula: 0, aceitouJesus: false, celulaId: CELL_ID, liderId: null,
    aptoLider: false, liderDeCelula: false, arquivada: false, ...extra,
  };
}

const digits = (value: string) => value.replace(/\D/g, "");

async function json(route: Route, status: number, body: unknown) {
  await route.fulfill({ status, headers: cors, contentType: "application/json", body: JSON.stringify(body) });
}

/** Store em memória: POST/PATCH persistem e o GET seguinte devolve o estado novo. */
/**
 * Semântica do PATCH para campo opcional enviado como null explícito:
 *  - "publicado": base publicada (5d1c8ba0/6686fafc) — `if payload.email is not None`,
 *    ou seja, null é IGNORADO e o valor antigo permanece;
 *  - "candidato-8504e4d6": backend candidato (8504e4d6; final 0354872d só ajusta
 *    colisão de telefone, sem mudar esta semântica), NÃO publicado — campo
 *    presente em model_fields_set é gravado, então null LIMPA o valor.
 * Ambos são mocks; nenhum simula o backend real.
 */
type PatchSemantics = "publicado" | "candidato-8504e4d6";

async function contactsContract(page: Page, patchSemantics: PatchSemantics = "publicado") {
  const people: Contact[] = [
    person(1, { nome: "Ana Cap28a" }),
    person(2, { nome: "Bruno Cap28a" }),
  ];
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  let created = 0;
  await page.route(`${API_URL}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (method === "OPTIONS") { await route.fulfill({ status: 204, headers: cors }); return; }
    // Coleções /enviar: contrato futuro 200. Detalhe: formato ANTIGO da main (CAP58c E2: sem formulário, sem aptidão).
    if (method === "GET" && ["/enviar/pessoas", "/enviar/historico"].includes(path)) {
      await json(route, 200, { items: [], total: 0, page: 1, page_size: 25 }); return;
    }
    const evaluation = /^\/enviar\/pessoas\/([^/]+)\/avaliacoes$/.exec(path);
    if (evaluation && method === "GET") {
      const target = people.find((p) => p.id === evaluation[1]);
      await json(route, 200, {
        pessoa_id: evaluation[1], nome: target?.nome ?? "", apto_lider: false, origem: null,
        pendencias: { situacao: "pendente", status_regras: "aguarda confirmação pastoral", aviso_legado: null, pendencias: [] },
        avaliacoes: [],
      }); return;
    }
    if (path === "/cells" && method === "GET") {
      await json(route, 200, {
        items: [{ id: CELL_ID, nome: "Célula Cap28a", liderId: ACTOR_ID, ativo: true, coberturaEspiritual: "Laboratório", diaReuniao: null, horario: null }],
        page: 1, pageSize: 200, total: 1,
      }); return;
    }
    if (path === "/contacts" && method === "GET") {
      const pageNumber = Number(url.searchParams.get("page") ?? 1);
      const pageSize = Number(url.searchParams.get("pageSize") ?? 50);
      const view = url.searchParams.get("view") ?? "all";
      const filtered = view === "arquivadas" ? [] : people;
      await json(route, 200, {
        items: filtered.slice((pageNumber - 1) * pageSize, pageNumber * pageSize),
        page: pageNumber, pageSize, total: filtered.length,
      }); return;
    }
    if (path === "/contacts" && method === "POST") {
      const input = request.postDataJSON() as CreateContactInput;
      writes.push({ method, path, body: input });
      const existing = people.find((p) => digits(p.telefone) === digits(input.telefone));
      if (existing) { await json(route, 200, { contact: existing, deduped: true }); return; }
      created++;
      const contact = person(100 + created, {
        nome: input.nome, telefone: input.telefone, email: input.email ?? null,
        genero: input.genero ?? null, tipo: input.tipo ?? "contato", etapa: "ganhar",
        subetapa: "novo_contato", celulaId: null,
      });
      people.push(contact);
      await json(route, 200, { contact, deduped: false }); return;
    }
    const one = /^\/contacts\/(cap28a-person-\d+)$/.exec(path);
    if (one && method === "GET") {
      const found = people.find((p) => p.id === one[1]);
      if (found) await json(route, 200, found); else await json(route, 404, { detail: "Contato não encontrado" });
      return;
    }
    if (one && method === "PATCH") {
      const input = request.postDataJSON() as UpdateContactInput;
      writes.push({ method, path, body: input });
      const index = people.findIndex((p) => p.id === one[1]);
      if (index < 0) { await json(route, 404, { detail: "Contato não encontrado" }); return; }
      if (input.telefone != null && people.some((p, i) => i !== index && digits(p.telefone) === digits(input.telefone!))) {
        await json(route, 409, { detail: "Já existe outra pessoa com este telefone" }); return;
      }
      const current = people[index]!;
      // Espelha o backend: campos ausentes/None não mudam.
      people[index] = {
        ...current,
        ...(input.nome != null ? { nome: input.nome } : {}),
        ...(input.telefone != null ? { telefone: input.telefone } : {}),
        ...(patchSemantics === "candidato-8504e4d6"
          ? ("email" in input ? { email: input.email?.trim() || null } : {})
          : (input.email != null ? { email: input.email } : {})),
        ...(input.genero != null ? { genero: input.genero } : {}),
        ...(input.tipo != null ? { tipo: input.tipo } : {}),
      };
      await json(route, 200, people[index]); return;
    }
    if (method !== "GET" && path.startsWith("/contacts")) {
      writes.push({ method, path, body: request.postDataJSON() });
    }
    await route.fallback();
  });
  return { people, writes };
}

function expectSafety(safety: BrowserSafety) {
  expect(safety.externalRequests).toEqual([]);
  expect(safety.pageErrors).toEqual([]);
  const expected409 = /^Failed to load resource: the server responded with a status of 409\b/;
  expect(safety.consoleErrors.filter((error) => !expected409.test(error))).toEqual([]);
}

async function expectFits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
}

async function expectNoSeriousA11y(page: Page, selector: string) {
  const results = await new AxeBuilder({ page }).include(selector).analyze();
  const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

/** Em telas estreitas o detalhe cobre a lista; em largas, a lista segue visível. */
async function backToList(detail: ReturnType<Page["getByRole"]>) {
  const back = detail.getByRole("button", { name: "Voltar à lista de pessoas" });
  if (await back.isVisible()) await back.click();
}

test.beforeEach(async ({ request }) => { await resetHarness(request); });

for (const width of [390, 1440]) {
  test(`CAP28a: admin cadastra, deduplica e edita pessoa em ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const safety = await armBrowserSafety(page);
    const contract = await contactsContract(page);
    await loginThroughUi(page);
    await page.goto("/gestao#contatos");
    await expect(page.getByRole("heading", { name: "Pessoas", level: 2, exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Abrir pessoa: Ana Cap28a", exact: true })).toBeVisible();

    // 1) Duplicidade: telefone de Ana em outra formatação não cria pessoa nova.
    await page.getByRole("button", { name: "Cadastrar pessoa", exact: true }).click();
    let dialog = page.getByRole("dialog", { name: "Novo contato", exact: true });
    await expect(dialog.getByLabel("Nome", { exact: true })).toBeFocused();
    await expectNoSeriousA11y(page, "[role=dialog]");
    // Validação local: vazio não chega ao backend.
    await dialog.getByRole("button", { name: "Salvar contato", exact: true }).click();
    await expect(dialog.getByText("Informe o nome.", { exact: true })).toBeVisible();
    await expect(dialog.getByText("Telefone inválido.", { exact: true })).toBeVisible();
    expect(contract.writes).toEqual([]);
    await dialog.getByLabel("Nome", { exact: true }).fill("Ana Repetida Cap28a");
    await dialog.getByLabel("Telefone", { exact: true }).fill("+55 (00) 0000-0001");
    await dialog.getByRole("button", { name: "Salvar contato", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("status").filter({ hasText: "Já existe um contato com esse telefone — abrindo o existente." })).toBeVisible();
    const anaDetail = page.getByRole("region", { name: "Detalhes de Ana Cap28a" });
    await expect(anaDetail).toBeVisible();
    expect(contract.people).toHaveLength(2);
    await backToList(anaDetail);

    // 2) Criação nova: persiste no mock e aparece na lista recarregada.
    await page.getByRole("button", { name: "Cadastrar pessoa", exact: true }).click();
    dialog = page.getByRole("dialog", { name: "Novo contato", exact: true });
    await dialog.getByLabel("Nome", { exact: true }).fill("Clara Nova Cap28a");
    await dialog.getByLabel("Telefone", { exact: true }).fill("5500000009001");
    await dialog.getByLabel("E-mail", { exact: true }).fill("clara@example.test");
    await dialog.getByLabel("Tipo", { exact: true }).selectOption("visitante");
    await dialog.getByRole("button", { name: "Salvar contato", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("status").filter({ hasText: "Contato Clara Nova Cap28a criado." })).toBeVisible();
    const claraDetail = page.getByRole("region", { name: "Detalhes de Clara Nova Cap28a" });
    await expect(claraDetail).toBeVisible();
    expect(contract.people.map((p) => p.nome)).toContain("Clara Nova Cap28a");
    await backToList(claraDetail);
    await expect(page.getByRole("button", { name: "Abrir pessoa: Clara Nova Cap28a", exact: true })).toBeVisible();

    // 3) Edição: cancelar com rascunho pede confirmação e não grava.
    await page.getByRole("button", { name: "Abrir pessoa: Bruno Cap28a", exact: true }).click();
    let detail = page.getByRole("region", { name: "Detalhes de Bruno Cap28a" });
    await detail.getByRole("button", { name: "Editar dados", exact: true }).first().click();
    let edit = page.getByRole("dialog", { name: "Editar pessoa", exact: true });
    await expect(edit.getByLabel("Nome", { exact: true })).toHaveValue("Bruno Cap28a");
    await edit.getByLabel("Nome", { exact: true }).fill("Bruno Rascunho Cap28a");
    await page.keyboard.press("Escape");
    await expect(edit.getByRole("alert")).toContainText("Descartar alterações não salvas?");
    await edit.getByRole("button", { name: "Descartar alterações", exact: true }).click();
    await expect(edit).toBeHidden();
    expect(contract.writes.filter((w) => w.method === "PATCH")).toEqual([]);

    // 4) Edição com telefone de outra pessoa: 409 inline, rascunho preservado.
    await detail.getByRole("button", { name: "Editar dados", exact: true }).first().click();
    edit = page.getByRole("dialog", { name: "Editar pessoa", exact: true });
    await edit.getByLabel("Nome", { exact: true }).fill("Bruno Editado Cap28a");
    await edit.getByLabel("Telefone", { exact: true }).fill("550000000001");
    await edit.getByRole("button", { name: "Salvar alterações", exact: true }).click();
    await expect(edit.getByRole("alert")).toContainText("Já existe outra pessoa com este telefone");
    await expect(edit.getByLabel("Nome", { exact: true })).toHaveValue("Bruno Editado Cap28a");
    await expect(edit.getByLabel("Telefone", { exact: true })).toHaveValue("550000000001");
    await expectNoSeriousA11y(page, "[role=dialog]");
    await page.screenshot({ path: testInfo.outputPath(`cap28a-edicao-erro-${width}.png`), fullPage: true });

    // 5) Corrige e salva: PATCH só com o que mudou; lista e detalhe atualizam.
    await edit.getByLabel("Telefone", { exact: true }).fill("550000000002");
    await edit.getByRole("button", { name: "Salvar alterações", exact: true }).click();
    await expect(edit).toBeHidden();
    await expect(page.getByRole("status").filter({ hasText: "Bruno Editado Cap28a atualizado." })).toBeVisible();
    detail = page.getByRole("region", { name: "Detalhes de Bruno Editado Cap28a" });
    await expect(detail).toBeVisible();
    await backToList(detail);
    await expect(page.getByRole("button", { name: "Abrir pessoa: Bruno Editado Cap28a", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Abrir pessoa: Bruno Cap28a", exact: true })).toHaveCount(0);
    await expectFits(page);
    await page.screenshot({ path: testInfo.outputPath(`cap28a-pessoas-${width}.png`), fullPage: true });

    expect(contract.writes).toEqual([
      { method: "POST", path: "/contacts", body: { nome: "Ana Repetida Cap28a", telefone: "+55 (00) 0000-0001", email: null, genero: null, tipo: "contato" } },
      { method: "POST", path: "/contacts", body: { nome: "Clara Nova Cap28a", telefone: "5500000009001", email: "clara@example.test", genero: null, tipo: "visitante" } },
      { method: "PATCH", path: "/contacts/cap28a-person-2", body: { nome: "Bruno Editado Cap28a", telefone: "550000000001" } },
      { method: "PATCH", path: "/contacts/cap28a-person-2", body: { nome: "Bruno Editado Cap28a" } },
    ]);
    expect(contract.people.find((p) => p.id === "cap28a-person-2")).toMatchObject({ nome: "Bruno Editado Cap28a", telefone: "550000000002" });
    await attachJson(testInfo, "cap28a-contracts", contract);
    expectSafety(safety);
  });
}

for (const patchSemantics of ["publicado", "candidato-8504e4d6"] as const) {
  test(`CAP28a: limpar e-mail envia null explícito (mock ${patchSemantics})`, async ({ page }) => {
    const safety = await armBrowserSafety(page);
    const contract = await contactsContract(page, patchSemantics);
    contract.people[0] = { ...contract.people[0]!, email: "ana.cap28a@example.test" };
    await loginThroughUi(page);
    await page.goto("/gestao#contatos");
    await page.getByRole("button", { name: "Abrir pessoa: Ana Cap28a", exact: true }).click();
    const detail = page.getByRole("region", { name: "Detalhes de Ana Cap28a" });
    await detail.getByRole("button", { name: "Editar dados", exact: true }).first().click();
    const edit = page.getByRole("dialog", { name: "Editar pessoa", exact: true });
    await expect(edit.getByLabel("E-mail", { exact: true })).toHaveValue("ana.cap28a@example.test");
    await edit.getByLabel("E-mail", { exact: true }).fill("");
    await edit.getByRole("button", { name: "Salvar alterações", exact: true }).click();
    await expect(edit).toBeHidden();
    await expect(page.getByRole("status").filter({ hasText: "Ana Cap28a atualizado." })).toBeVisible();
    // O frontend envia exatamente o null explícito, igual nos dois contratos.
    expect(contract.writes).toEqual([
      { method: "PATCH", path: "/contacts/cap28a-person-1", body: { email: null } },
    ]);

    // Pós-reload: lista e detalhe refletem o que o mock persistiu.
    await page.reload();
    await page.goto("/gestao#contatos");
    await page.getByRole("button", { name: "Abrir pessoa: Ana Cap28a", exact: true }).click();
    const reloaded = page.getByRole("region", { name: "Detalhes de Ana Cap28a" });
    const percurso = reloaded.locator("details").filter({ hasText: "Contato e percurso" });
    await percurso.locator("summary").click();
    await expect(percurso.getByText("Decisão por Jesus", { exact: true })).toBeVisible();
    if (patchSemantics === "candidato-8504e4d6") {
      expect(contract.people[0]!.email).toBeNull();
      await expect(percurso.getByText("ana.cap28a@example.test", { exact: true })).toHaveCount(0);
    } else {
      // Legado publicado: null ignorado; o e-mail antigo volta após reload.
      expect(contract.people[0]!.email).toBe("ana.cap28a@example.test");
      await expect(percurso.getByText("ana.cap28a@example.test", { exact: true })).toBeVisible();
    }
    expectSafety(safety);
  });
}

// Gate de UI: prova só que o painel Pessoas (admin-only no frontend) não é
// alcançado; não afirma que o backend proíbe POST /contacts para pastor.
test("CAP28a: papel não elegível (pastor sem admin) não alcança o painel Pessoas (gate UI)", async ({ page }) => {
  const safety = await armBrowserSafety(page);
  const contract = await contactsContract(page);
  await page.route(`${API_URL}/auth/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== "/auth/me" && url.pathname !== "/auth/bootstrap") { await route.fallback(); return; }
    const me = {
      appUserId: ACTOR_ID, churchId: "00000000-0000-4000-8000-000000000002",
      email: "pastor.cap28a@example.test", nome: "Pastor Sintético", chatNome: "Pastor Sintético",
      roles: ["pastor"], isOwner: false, igrejaNome: "Igreja Laboratório", igrejaLogoUrl: null,
    };
    // Bootstrap ausente (404) usa o caminho compatível /auth/me + matriz padrão.
    if (url.pathname === "/auth/bootstrap") { await json(route, 404, { detail: "Not Found" }); return; }
    await json(route, 200, me);
  });
  await loginThroughUi(page);
  await page.goto("/gestao#contatos");
  // Não-admin é devolvido ao painel operacional; Pessoas (admin-only) não renderiza.
  await expect(page).not.toHaveURL(/\/gestao/);
  await expectDashboardContextReady(page);
  await expect(page.getByRole("heading", { name: "Pessoas", level: 2, exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Cadastrar pessoa", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Editar dados", exact: true })).toHaveCount(0);
  await page.goto("/#contatos");
  await expectDashboardContextReady(page);
  await expect(page.getByRole("heading", { name: "Pessoas", level: 2, exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Cadastrar pessoa", exact: true })).toHaveCount(0);
  expect(contract.writes).toEqual([]);
  expectSafety(safety);
});
