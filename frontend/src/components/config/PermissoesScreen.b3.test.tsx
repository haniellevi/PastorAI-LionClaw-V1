// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  expireSession: vi.fn(),
  fetchPermissions: vi.fn(),
  savePermissions: vi.fn(),
  setMatrix: vi.fn(),
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ token: "tenant-token-sintetico", expireSession: mocks.expireSession }),
}));

vi.mock("@/lib/permissions-context", () => ({
  usePermissions: () => ({ setMatrix: mocks.setMatrix }),
}));

vi.mock("@/lib/roles-api", async () => ({
  ...(await vi.importActual<typeof import("@/lib/roles-api")>("@/lib/roles-api")),
  fetchPermissions: mocks.fetchPermissions,
  savePermissions: mocks.savePermissions,
}));

import { ApiError } from "@/lib/dashboard-api";
import { DEFAULT_PERMISSIONS, INBOX_ROLES, type PermissionMatrix } from "@/lib/permissions";
import { ROLE_DEFS } from "@/lib/roles";

import { PermissoesScreen } from "./PermissoesScreen";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function cloneDefaultMatrix(): PermissionMatrix {
  return Object.fromEntries(
    Object.entries(DEFAULT_PERMISSIONS).map(([role, screens]) => [role, [...screens]]),
  ) as PermissionMatrix;
}

function findDesktopInboxCheckbox(roleLabel: string): HTMLInputElement | null {
  const desktop = container.querySelector(".perm-desktop");
  return (
    desktop?.querySelector<HTMLInputElement>(
      `input[type="checkbox"][aria-label="${roleLabel} vê Conversas"]`,
    ) ?? null
  );
}

function desktopInboxCheckbox(roleLabel: string): HTMLInputElement {
  const el = findDesktopInboxCheckbox(roleLabel);
  if (!el) throw new Error(`Checkbox desktop para "${roleLabel}" não encontrado`);
  return el;
}

function findMobileInboxCheckbox(roleLabel: string): HTMLInputElement | null {
  const mobile = container.querySelector(".perm-mobile");
  return (
    mobile?.querySelector<HTMLInputElement>(
      `input[type="checkbox"][aria-label="${roleLabel} vê Conversas"]`,
    ) ?? null
  );
}

function buttonByText(label: string): HTMLButtonElement {
  const btn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === label,
  );
  if (!btn) throw new Error(`Botão "${label}" não encontrado`);
  return btn;
}

async function renderScreen(initialMatrix: PermissionMatrix = cloneDefaultMatrix()) {
  mocks.fetchPermissions.mockResolvedValueOnce(initialMatrix);
  await act(async () => {
    root.render(h(PermissoesScreen));
  });
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("PermissoesScreen — CAP12 / B3 (A1–A7)", () => {
  it("A2: não renderiza checkbox de Conversas para papéis não elegíveis no desktop e mobile com motivo acessível", async () => {
    await renderScreen();

    const rows = [...container.querySelectorAll<HTMLTableRowElement>(".perm-table tbody tr")];
    for (const role of ["lider_mult", "membro"] as const) {
      const label = ROLE_DEFS[role].label;
      expect(findDesktopInboxCheckbox(label)).toBeNull();

      const row = rows.find((r) => r.querySelector("th")?.textContent === label);
      expect(row).toBeDefined();
      const lockedCell = row!.querySelectorAll("td")[1]!; // coluna Conversas (logo após Hoje)
      expect(lockedCell.classList.contains("locked")).toBe(true);
      expect(lockedCell.getAttribute("title")).toBe("Restrito aos papéis de atendimento");
      expect(lockedCell.textContent).toContain("Indisponível");
      expect(lockedCell.querySelector(".sr-only")?.textContent).toContain(
        "Restrito aos papéis de atendimento",
      );
    }

    // Visão mobile também não renderiza checkbox e exibe o motivo visível quando selecionado.
    const roleSelect = container.querySelector<HTMLSelectElement>("#permission-role")!;
    for (const role of ["lider_mult", "membro"] as const) {
      await act(async () => {
        roleSelect.value = role;
        roleSelect.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const label = ROLE_DEFS[role].label;
      expect(findMobileInboxCheckbox(label)).toBeNull();
      const mobileRows = [...container.querySelectorAll(".perm-mobile .perm-access-row")];
      const conversasRow = mobileRows.find((r) => r.textContent?.includes("Conversas"));
      expect(conversasRow?.textContent).toContain("Restrito aos papéis de atendimento");
    }
  });

  it("A1/A4: ignora concessão legada de inbox em papel não elegível no GET, sem sujar rascunho e preservando celulas/relatorios", async () => {
    const legacy = cloneDefaultMatrix();
    legacy.membro = ["dashboard", "inbox", "calendario"];
    legacy.lider_mult = ["dashboard", "inbox"];
    await renderScreen(legacy);

    expect(findDesktopInboxCheckbox("Membro")).toBeNull();
    expect(findDesktopInboxCheckbox("Líder de Multiplicação")).toBeNull();
    expect(buttonByText("Salvar permissões").disabled).toBe(true);
    expect(container.querySelector(".perm-review")).toBeNull();
    expect(mocks.setMatrix).toHaveBeenLastCalledWith(
      expect.objectContaining({
        membro: ["dashboard", "calendario"],
        lider_mult: ["dashboard"],
      }),
    );

    // Ao editar outra permissão e salvar, PUT nunca envia inbox para membro/lider_mult e preserva celulas/relatorios.
    mocks.savePermissions.mockImplementation(async (_token, matrix) => matrix);
    const opGanhar = container
      .querySelector(".perm-desktop")!
      .querySelector<HTMLInputElement>('input[aria-label="Operador vê Ganhar"]')!;
    await act(async () => opGanhar.click());
    await act(async () => buttonByText("Salvar permissões").click());

    expect(mocks.savePermissions).toHaveBeenCalledTimes(1);
    const sent = mocks.savePermissions.mock.calls[0]![1] as PermissionMatrix;
    expect(sent.membro).not.toContain("inbox");
    expect(sent.lider_mult).not.toContain("inbox");
    expect(sent.pastor).toEqual(expect.arrayContaining(["celulas", "relatorios"]));
  });

  it("A3: permite remover e reconceder Conversas para os 5 papéis fixos elegíveis", async () => {
    await renderScreen();
    mocks.savePermissions.mockImplementation(async (_token, matrix) => matrix);

    for (const role of INBOX_ROLES) {
      const cb = desktopInboxCheckbox(ROLE_DEFS[role].label);
      expect(cb.disabled).toBe(false);
      expect(cb.checked).toBe(true);
    }

    const opCheckbox = desktopInboxCheckbox("Operador");
    await act(async () => opCheckbox.click());
    expect(opCheckbox.checked).toBe(false);
    expect(container.textContent).toContain("Operador: remover Conversas");

    await act(async () => buttonByText("Salvar permissões").click());
    expect(mocks.savePermissions).toHaveBeenCalledTimes(1);
    expect(mocks.savePermissions.mock.calls[0]?.[1]?.operador).not.toContain("inbox");
    expect(container.querySelector(".toast.ok")?.textContent).toContain(
      "Permissões salvas — menu atualizado.",
    );
    expect(mocks.setMatrix).toHaveBeenLastCalledWith(
      expect.objectContaining({
        operador: expect.not.arrayContaining(["inbox"]),
      }),
    );

    // Reconceder ao papel fixo
    await act(async () => desktopInboxCheckbox("Operador").click());
    expect(desktopInboxCheckbox("Operador").checked).toBe(true);
    expect(container.textContent).toContain("Operador: liberar Conversas");

    await act(async () => buttonByText("Salvar permissões").click());
    expect(mocks.savePermissions).toHaveBeenCalledTimes(2);
    expect(mocks.savePermissions.mock.calls[1]?.[1]?.operador).toContain("inbox");
    expect(mocks.setMatrix).toHaveBeenLastCalledWith(
      expect.objectContaining({
        operador: expect.arrayContaining(["inbox"]),
      }),
    );
  });

  it("preserva rascunho e anuncia erro com role=alert sem falsa permissão quando salvar falha", async () => {
    await renderScreen();
    mocks.savePermissions.mockRejectedValueOnce(new ApiError(500, "Falha ao gravar matriz."));

    const opCheckbox = desktopInboxCheckbox("Operador");
    await act(async () => opCheckbox.click());
    expect(opCheckbox.checked).toBe(false);

    await act(async () => buttonByText("Salvar permissões").click());

    expect(opCheckbox.checked).toBe(false);
    expect(buttonByText("Salvar permissões").disabled).toBe(false);
    const errToast = container.querySelector(".toast.err");
    expect(errToast?.getAttribute("role")).toBe("alert");
    expect(errToast?.textContent).toContain("Falha ao gravar matriz.");
    expect(container.querySelector(".toast.ok")).toBeNull();
    expect(mocks.setMatrix).toHaveBeenCalledTimes(1);
  });

  it("evita toast enganoso e adota matriz efetiva quando servidor ajusta restrição", async () => {
    await renderScreen();
    mocks.savePermissions.mockImplementationOnce(async (_token, matrix) => ({
      ...matrix,
      operador: ["dashboard", "celulas"],
    }));

    const ganharOperador = container
      .querySelector(".perm-desktop")!
      .querySelector<HTMLInputElement>('input[aria-label="Operador vê Ganhar"]')!;
    expect(ganharOperador.checked).toBe(true);
    await act(async () => ganharOperador.click());

    await act(async () => buttonByText("Salvar permissões").click());

    expect(
      container
        .querySelector(".perm-desktop")!
        .querySelector<HTMLInputElement>('input[aria-label="Operador vê Ganhar"]')!.checked,
    ).toBe(false);
    expect(desktopInboxCheckbox("Operador").checked).toBe(false);
    expect(container.querySelector(".toast.ok")).toBeNull();
    const errToast = container.querySelector(".toast.err");
    expect(errToast?.getAttribute("role")).toBe("alert");
    expect(errToast?.textContent).toContain("foram ignoradas");
    expect(errToast?.textContent).toContain("ajustou a matriz");
    expect(buttonByText("Salvar permissões").disabled).toBe(true);
    expect(mocks.setMatrix).toHaveBeenLastCalledWith(
      expect.objectContaining({
        operador: ["dashboard", "celulas"],
      }),
    );
  });

  it("exibe erro ao carregar matriz e recupera com Tentar novamente", async () => {
    mocks.fetchPermissions
      .mockRejectedValueOnce(new ApiError(503, "Serviço temporariamente indisponível."))
      .mockResolvedValueOnce(cloneDefaultMatrix());

    await act(async () => {
      root.render(h(PermissoesScreen));
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Serviço temporariamente indisponível.",
    );
    expect(container.querySelector(".perm-table")).toBeNull();

    await act(async () => buttonByText("Tentar novamente").click());

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(findDesktopInboxCheckbox("Membro")).toBeNull();
    expect(desktopInboxCheckbox("Operador").disabled).toBe(false);
  });
});
