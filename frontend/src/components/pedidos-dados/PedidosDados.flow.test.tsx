// @vitest-environment jsdom
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { PedidosDados } from "./PedidosDados";

const bridge = process.env.CAP50_BRIDGE;
const python = process.env.CAP50_PYTHON;

it.skipIf(!bridge || !python)("exercita as duas telas contra o router real", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const child = spawn(python!, [bridge!], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let queue = Promise.resolve();
  function command(data: object) {
    const work = queue.then(async () => {
      child.stdin.write(JSON.stringify(data) + "\n");
      const line = await lines.next();
      if (line.done) throw new Error("Ponte CAP-50 encerrada");
      return JSON.parse(line.value);
    });
    queue = work.then(() => undefined, () => undefined);
    return work;
  }

  let delayLookup: (() => void) | undefined;
  let holdLookup = false;
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input, "http://fixture.invalid");
    const result = await command({
      path: url.pathname.replace(/^\/fechado/, "") + url.search,
      closed: url.pathname.startsWith("/fechado/"),
      method: init.method,
      authorization: new Headers(init.headers).get("Authorization"),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    if (holdLookup && /^\/pedidos-dados\/[0-9a-f-]{36}$/.test(url.pathname)) {
      await new Promise<void>((resolve) => { delayLookup = resolve; });
    }
    return new Response(JSON.stringify(result.body), { status: result.status });
  });

  const holder = document.createElement("div");
  const administrator = document.createElement("div");
  document.body.append(holder, administrator);
  const holderRoot = createRoot(holder);
  const adminRoot = createRoot(administrator);
  const render = async (token: string, base = "") => act(async () => {
    holderRoot.render(<PedidosDados base={base} token={token} sessionScope={token} />);
  });
  const wait = (check: () => void) => vi.waitFor(async () => {
    await act(async () => {});
    check();
  });
  const waitText = (node: HTMLElement, value: string) => wait(
    () => expect(node.textContent).toContain(value),
  );
  const click = async (node: HTMLElement, label: string) => {
    const button = [...node.querySelectorAll("button")].find((element) => element.textContent === label);
    expect(button).toBeDefined();
    await act(async () => { button!.click(); await queue; });
  };
  async function consult(protocol: string) {
    const input = holder.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, protocol);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(holder, "Acompanhar pedido");
  }

  try {
    const direct = await command({ method: "GET", path: "/pedidos-dados/admin", authorization: "Bearer admin" });
    expect(direct.status).toBe(200);
    expect(direct.body).toHaveLength(50);
    await render("titular", "/fechado");
    await act(async () => { await queue; });
    expect(holder.textContent).toBe("");
    await render("titular");
    await waitText(holder, "Registrar pedido");
    await click(holder, "Registrar pedido");
    await waitText(holder, "Recebido");
    const protocol = holder.querySelector(".dados-protocolo")!.textContent!;
    await click(holder, "Registrar pedido");
    await waitText(holder, protocol);
    expect((await command({ control: "stats" })).created).toBe(1);

    await act(async () => adminRoot.render(<PedidosDados base="" token="admin" sessionScope="admin" admin />));
    await waitText(administrator, protocol);
    await click(administrator, "Próxima");
    await wait(() => expect(administrator.querySelectorAll("li")).toHaveLength(2));
    await click(administrator, "Anterior");
    await waitText(administrator, protocol);
    const select = administrator.querySelector("select")!;
    await act(async () => {
      select.value = "concluido";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await consult(protocol);
    await waitText(holder, "Concluído");
    expect((await command({ control: "stats" })).created).toBe(1);

    holdLookup = true;
    await consult(protocol);
    await wait(() => expect(delayLookup).toBeDefined());
    await render("outra");
    await waitText(holder, "Registrar pedido");
    await act(async () => delayLookup!());
    expect(holder.textContent).not.toContain(protocol);
    holdLookup = false;
    await consult(protocol);
    await waitText(holder, "Não foi possível acessar");
    expect(holder.textContent).not.toContain(protocol);

    await command({ control: "revoke" });
    await click(administrator, "Próxima");
    await wait(() => expect(administrator.querySelectorAll("li")).toHaveLength(0));
  } finally {
    await act(async () => { holderRoot.unmount(); adminRoot.unmount(); });
    child.stdin.end();
    holder.remove();
    administrator.remove();
    vi.unstubAllGlobals();
  }
}, 15000);
