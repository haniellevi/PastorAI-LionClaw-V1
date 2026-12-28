import { expect, test } from "@playwright/test";
import type { EventItem, UpdateEventInput } from "../src/lib/events-api";

import { resolveM09Urls } from "./support/loopback-url.mjs";

const { app: { origin: app }, api: { origin: api } } = resolveM09Urls();

for (const scenario of [
  { current: 1, option: "1", expected: 1 },
  { current: 8760, option: "8760", expected: 8760 },
  { current: 8761, option: "none", expected: null },
  { current: -1, option: "none", expected: null },
  { current: 1.5, option: "none", expected: null },
  { current: 0, option: "0", expected: 0 },
  { current: 24, option: "24", expected: 24 },
  { current: 24, option: "2", expected: 2 },
  { current: 24, option: "none", expected: null },
  { current: 1, option: undefined, expected: undefined },
]) {
  test(`reagendamento com janela ${scenario.current} e decisão ${scenario.option ?? "cancelar"}`, async ({ page }, testInfo) => {
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo" }).format(new Date());
    const event: EventItem = {
      id: "agenda-268", titulo: "Evento sintético", data: today, hora: "19:00",
      descricao: null, googleEventId: null, sincronizado: false,
      status: "confirmado", origem: "manual", antecedenciaHoras: scenario.current,
      publicoAlvo: ["pastores"], notificarEm: `${today}T17:00:00-03:00`,
    };
    const other = { ...event, id: "outro", titulo: "Segundo evento sintético", antecedenciaHoras: 24 };
    const profile = {
      appUserId: "operador-ficticio", churchId: "igreja-ficticia", nome: "Operador fictício",
      roles: ["pastor"], email: "operador@example.invalid", isOwner: false, chatNome: null, igrejaNome: null, igrejaLogoUrl: null,
    };
    const puts: UpdateEventInput[] = [];
    let status = 409;
    let detail: unknown = { code: "reminder_choice_required" };
    await page.addInitScript(() => {
      localStorage.setItem("pastorai:token", "token-ficticio");
    });
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === app) return route.continue();
      if (url.origin !== api) return route.abort();
      const headers = {
        "Access-Control-Allow-Origin": app,
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
      };
      const method = route.request().method();
      if (method === "OPTIONS") return route.fulfill({ status: 204, headers });
      if (method === "PUT" && url.pathname === "/events/agenda-268") {
        const body = route.request().postDataJSON() as UpdateEventInput;
        puts.push(body);
        return route.fulfill({ status, headers, json: status === 200 ? { ...event, ...body } : { detail } });
      }
      if (method !== "GET") return route.abort();
      if (url.pathname === "/auth/bootstrap") return route.fulfill({ headers, json: { user: profile, permissions: { matriz: { pastor: ["dashboard", "calendario"] } } } });
      const items = url.pathname === "/events" ? [event, other] : [];
      const json = url.pathname === "/auth/me" ? profile
        : { items, total: items.length, page: 1, pageSize: 200 };
      return route.fulfill({ headers, json });
    });
    await page.goto(app + "/#calendario");
    await page.getByRole("button", { name: /^Evento sintético/ }).first().click();
    await page.getByRole("button", { name: "Editar", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Editar evento" });
    await form.getByLabel("Título").fill("Título digitado");
    await form.getByLabel("Hora").fill("20:00");
    await form.getByLabel("Descrição").fill("Descrição digitada");
    const save = form.getByRole("button", { name: "Salvar alterações" });
    const choice = form.getByLabel("Lembrete após reagendar");
    for (const failure of [422, 500, 409]) {
      status = failure;
      detail = failure === 409 ? { code: "outro_conflito", message: "Outro conflito" } : "Falha fictícia";
      await save.click();
      await expect(form.getByRole("alert")).toHaveText(failure === 409 ? "Outro conflito" : "Falha fictícia");
      await expect(choice).toHaveCount(0);
    }
    puts.length = 0;
    status = 409;
    detail = { code: "reminder_choice_required" };
    await save.click();
    await expect(choice).toBeVisible();
    if (scenario.current === 24 && scenario.option === "2") {
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await choice.scrollIntoViewIfNeeded();
        await page.screenshot({ path: testInfo.outputPath(`agenda-${width}.png`) });
      }
    }
    await expect(save).toBeDisabled();
    const catalog = ["2", "24", "72", "168"];
    const extra = [0, 1, 8760].includes(scenario.current) ? [String(scenario.current)] : [];
    expect(await choice.locator("option").evaluateAll((options) =>
      options.map((option) => (option as HTMLOptionElement).value),
    )).toEqual(["", "none", ...extra, ...catalog]);
    await expect(form.getByLabel("Título")).toHaveValue("Título digitado");
    await expect(form.getByLabel("Hora")).toHaveValue("20:00");
    await expect(form.getByLabel("Descrição")).toHaveValue("Descrição digitada");
    expect(puts).toHaveLength(1);
    expect(puts[0]).not.toHaveProperty("antecedenciaHoras");
    expect(puts[0]).not.toHaveProperty("publicoAlvo");
    if (scenario.option === undefined) {
      await form.getByRole("button", { name: "Cancelar" }).click();
      await expect(form).toHaveCount(0);
      expect(puts).toHaveLength(1);
      await page.getByRole("button", { name: /^Segundo evento sintético/ }).first().click();
      await page.getByRole("button", { name: "Editar", exact: true }).click();
      await expect(form.getByLabel("Título")).toHaveValue(other.titulo);
      await expect(choice).toHaveCount(0);
      await expect(form.getByLabel("Janela do lembrete").locator('option[value="1"]')).toHaveCount(0);
      await form.getByRole("button", { name: "Cancelar" }).click();
      await page.getByRole("button", { name: "Novo evento", exact: true }).click();
      const create = page.getByRole("dialog", { name: "Novo evento" });
      await expect(create.getByLabel("Lembrete após reagendar")).toHaveCount(0);
      await expect(create.getByLabel("Janela do lembrete").locator('option[value="1"]')).toHaveCount(0);
      expect(puts).toHaveLength(1);
      return;
    }
    await choice.selectOption(scenario.option);
    await expect(save).toBeEnabled();
    expect(puts).toHaveLength(1);
    const chosenPayload = { ...puts[0], antecedenciaHoras: scenario.expected };
    if (scenario.expected === 0) {
      status = 422;
      detail = "Corrija o início do evento.";
      await save.click();
      await expect(form.getByText("Corrija o início do evento.")).toBeVisible();
      await expect(choice).toHaveValue("0");
      expect(puts[1]).toEqual(chosenPayload);
      await form.getByLabel("Hora").fill("21:00");
    }
    status = 200;
    await save.click();
    await expect(form).toHaveCount(0);
    if (scenario.expected === 0) {
      expect(puts).toEqual([puts[0], chosenPayload, { ...chosenPayload, hora: "21:00" }]);
    } else {
      expect(puts).toEqual([puts[0], chosenPayload]);
    }
    await expect(page.getByRole("status").filter({ hasText: "Título digitado" })).toBeVisible();
  });
}
