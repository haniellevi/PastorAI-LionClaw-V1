/**
 * Telas CENTRAL_ONLY vencem a matriz PERSISTIDA (REPORT-SOT-REMEDIATION-1).
 *
 * Antes, tirar `relatorios` só de DEFAULT_PERMISSIONS não bastava: um tenant que
 * já tivesse salvo `operador -> relatorios` continuava com `canSee` true, o
 * AppShell renderizava #relatorios e o GET /reports respondia 403.
 *
 * Espelha backend/tests/test_permissions_central_only.py.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  allowedScreens,
  canSee,
  CENTRAL_ONLY,
  CENTRAL_ROLE,
  INBOX_ROLES,
  INBOX_SCREEN,
  isInboxEligibleRole,
  type PermissionMatrix,
} from "./permissions";
import type { Role } from "./roles";

/** Partes escondidas neste teste. Vazio = todas à mostra. */
const escondidas = vi.hoisted(() => new Set<string>());
vi.mock("./hidden-features", () => ({ isHidden: (parte: string) => escondidas.has(parte) }));

const RELATORIOS = "relatorios";
const CENTRAL_CELULA = "central-celula";
const CENTRAL_SCREENS = [CENTRAL_CELULA, RELATORIOS] as const;

const NAO_CENTRAL: Role[] = [
  "operador",
  "lider_celula",
  "lider_g12",
  "lider_mult",
  "lider_consol",
  "membro",
];

describe("CENTRAL_ONLY — matriz customizada não reabre a tela", () => {
  it("declara Central de Célula e relatórios como Central-only", () => {
    expect(CENTRAL_ONLY).toEqual(expect.arrayContaining([...CENTRAL_SCREENS]));
    expect(CENTRAL_ROLE).toBe("pastor");
  });

  it.each(NAO_CENTRAL)("matriz persistida não concede Central a %s", (papel) => {
    const matrix: PermissionMatrix = { [papel]: ["dashboard", ...CENTRAL_SCREENS] };
    for (const tela of CENTRAL_SCREENS) {
      expect(canSee(tela, [papel], matrix)).toBe(false);
      expect(allowedScreens([papel], matrix)).not.toContain(tela);
    }
  });

  it.each(NAO_CENTRAL)("default também nega telas Central-only a %s", (papel) => {
    for (const tela of CENTRAL_SCREENS) expect(canSee(tela, [papel])).toBe(false);
  });

  it("somar papéis não-Central não desbloqueia", () => {
    const matrix: PermissionMatrix = {
      operador: [RELATORIOS],
      lider_celula: [RELATORIOS],
    };
    expect(canSee(RELATORIOS, ["operador", "lider_celula"], matrix)).toBe(false);
  });
});

describe("CENTRAL_ONLY — pastor e admin continuam permitidos", () => {
  it("pastor vê relatorios pelo default", () => {
    expect(canSee(RELATORIOS, ["pastor"])).toBe(true);
    expect(allowedScreens(["pastor"])).toContain(RELATORIOS);
  });

  it("pastor vê relatorios com matriz customizada", () => {
    const matrix: PermissionMatrix = { pastor: ["dashboard", RELATORIOS] };
    expect(canSee(RELATORIOS, ["pastor"], matrix)).toBe(true);
  });

  it("pastor acumulado com papel não-Central mantém a tela", () => {
    const matrix: PermissionMatrix = { pastor: [RELATORIOS], operador: ["inbox"] };
    expect(canSee(RELATORIOS, ["pastor", "operador"], matrix)).toBe(true);
  });

  it("admin mantém acesso implícito", () => {
    expect(canSee(RELATORIOS, ["admin"], { operador: [] })).toBe(true);
  });

  it("a regra só REMOVE: pastor sem a tela na matriz não entra", () => {
    expect(canSee(RELATORIOS, ["pastor"], { pastor: ["inbox"] })).toBe(false);
  });
});

describe("CENTRAL_ONLY — sem regressão nas demais telas", () => {
  it("matriz customizada preserva as outras telas do operador", () => {
    const matrix: PermissionMatrix = {
      operador: ["inbox", "ganhar", "celulas", RELATORIOS],
    };
    for (const tela of ["inbox", "ganhar", "celulas", "dashboard"]) {
      expect(canSee(tela, ["operador"], matrix)).toBe(true);
    }
    expect(canSee(RELATORIOS, ["operador"], matrix)).toBe(false);
  });

  it("allowedScreens remove só a Central-only", () => {
    const matrix: PermissionMatrix = {
      lider_celula: ["inbox", "minha-celula", CENTRAL_CELULA, RELATORIOS],
    };
    expect(allowedScreens(["lider_celula"], matrix).sort()).toEqual(
      ["dashboard", "inbox", "minha-celula"].sort(),
    );
  });

  it("dashboard continua garantido a todos", () => {
    expect(canSee("dashboard", ["membro"], { membro: [] })).toBe(true);
  });
});

describe("CENTRAL_ONLY — filtro POR PAPEL, não por ator", () => {
  // Com o filtro no ATOR ("o usuário tem pastor?"), a concessão de um papel
  // não-Central passava por carona: pastor + operador herdava `relatorios` do
  // operador mesmo com a concessão do pastor removida de propósito. Espelha
  // backend/tests/test_permissions_central_only.py.
  const FINDING: PermissionMatrix = { pastor: ["inbox"], operador: [RELATORIOS] };
  const POSITIVA: PermissionMatrix = { pastor: [RELATORIOS], operador: ["inbox"] };

  it("concessão de papel não-Central não pega carona no pastor", () => {
    expect(canSee(RELATORIOS, ["pastor", "operador"], FINDING)).toBe(false);
    expect(allowedScreens(["pastor", "operador"], FINDING)).not.toContain(RELATORIOS);
  });

  it("a ordem dos papéis não muda o veredito", () => {
    expect(canSee(RELATORIOS, ["operador", "pastor"], FINDING)).toBe(false);
    expect(canSee(RELATORIOS, ["operador", "pastor"], POSITIVA)).toBe(true);
  });

  it("caso positivo: a tela vinda do PRÓPRIO pastor é aceita", () => {
    expect(canSee(RELATORIOS, ["pastor", "operador"], POSITIVA)).toBe(true);
    expect(allowedScreens(["pastor", "operador"], POSITIVA)).toContain(RELATORIOS);
  });

  it("as demais telas dos dois papéis continuam sendo unidas", () => {
    const matrix: PermissionMatrix = {
      pastor: ["inbox", "celulas"],
      operador: ["ganhar", RELATORIOS],
    };
    const telas = allowedScreens(["pastor", "operador"], matrix);
    for (const tela of ["inbox", "celulas", "ganhar", "dashboard"]) {
      expect(telas).toContain(tela);
    }
    expect(telas).not.toContain(RELATORIOS);
  });

  it("admin acumulado mantém acesso implícito", () => {
    expect(canSee(RELATORIOS, ["admin", "operador"], FINDING)).toBe(true);
  });
});

it("UV não recebe concessão de papel não autorizado na matriz persistida", () => {
  expect(canSee("universidade-vida", ["operador"], { operador: ["universidade-vida"] })).toBe(false);
  expect(canSee("universidade-vida", ["lider_g12"], { lider_g12: ["universidade-vida"] })).toBe(false);
  expect(canSee("universidade-vida", ["lider_consol"])).toBe(true);
});

it("CD restringe concessões legadas e permite coordenação/responsável", () => {
  expect(canSee("capacitacao", ["lider_consol"])).toBe(true);
  expect(canSee("capacitacao", ["pastor"])).toBe(true);
  expect(canSee("capacitacao", ["operador"], { operador: ["capacitacao"] })).toBe(false);
  expect(canSee("capacitacao", ["lider_g12"], { lider_g12: ["capacitacao"] })).toBe(false);
});

describe("B3 — Conversas (inbox) restrita aos papéis fixos de atendimento", () => {
  const NAO_ELEGIVEIS: Role[] = ["lider_mult", "membro"];

  it("declara INBOX_SCREEN e exatamente os 5 papéis fixos do backend", () => {
    expect(INBOX_SCREEN).toBe("inbox");
    expect([...INBOX_ROLES].sort()).toEqual(
      ["lider_celula", "lider_consol", "lider_g12", "operador", "pastor"].sort(),
    );
    for (const role of INBOX_ROLES) {
      expect(isInboxEligibleRole(role)).toBe(true);
    }
    for (const role of NAO_ELEGIVEIS) {
      expect(isInboxEligibleRole(role)).toBe(false);
    }
    expect(isInboxEligibleRole("admin")).toBe(false);
  });

  it.each(NAO_ELEGIVEIS)("matriz persistida não concede inbox a papel não elegível (%s)", (papel) => {
    const matrix: PermissionMatrix = { [papel]: ["dashboard", "inbox", "calendario"] };
    expect(canSee("inbox", [papel], matrix)).toBe(false);
    expect(allowedScreens([papel], matrix)).not.toContain("inbox");
    expect(allowedScreens([papel], matrix)).toContain("calendario");
  });

  it("somar papéis não elegíveis com concessão legada não desbloqueia inbox", () => {
    const matrix: PermissionMatrix = {
      membro: ["dashboard", "inbox"],
      lider_mult: ["dashboard", "inbox", "g12"],
    };
    expect(canSee("inbox", ["membro", "lider_mult"], matrix)).toBe(false);
    expect(allowedScreens(["membro", "lider_mult"], matrix)).toContain("g12");
  });

  it("papel fixo elegível pode ter Conversas removida e reconcedida", () => {
    for (const role of INBOX_ROLES) {
      expect(canSee("inbox", [role])).toBe(true);
      expect(canSee("inbox", [role], { [role]: ["dashboard"] })).toBe(false);
      expect(canSee("inbox", [role], { [role]: ["dashboard", "inbox"] })).toBe(true);
    }
  });

  it("modelagem multipapel filtra por papel sem pegar carona nem ampliar acesso", () => {
    const semInboxNoFixo: PermissionMatrix = {
      operador: ["dashboard", "ganhar"],
      membro: ["dashboard", "inbox"],
    };
    expect(canSee("inbox", ["membro", "operador"], semInboxNoFixo)).toBe(false);
    expect(canSee("inbox", ["operador", "membro"], semInboxNoFixo)).toBe(false);

    const semInboxNoPastor: PermissionMatrix = {
      pastor: ["dashboard"],
      lider_mult: ["dashboard", "inbox"],
    };
    expect(canSee("inbox", ["pastor", "lider_mult"], semInboxNoPastor)).toBe(false);

    const comInboxNoFixo: PermissionMatrix = {
      operador: ["dashboard", "inbox"],
      membro: ["dashboard"],
    };
    expect(canSee("inbox", ["membro", "operador"], comInboxNoFixo)).toBe(true);
    expect(canSee("inbox", ["operador", "membro"], comInboxNoFixo)).toBe(true);
  });

  it("admin mantém acesso implícito mesmo com matriz restritiva", () => {
    expect(canSee("inbox", ["admin"], { membro: [] })).toBe(true);
    expect(canSee("inbox", ["admin", "membro"], { membro: [] })).toBe(true);
  });
});

describe("abas escondidas por enquanto", () => {
  beforeEach(() => {
    escondidas.add("universidadeVida").add("capacitacaoDestino");
  });
  afterEach(() => escondidas.clear());

  it.each(["universidade-vida", "capacitacao"])(
    "%s não abre para ninguém, nem para o administrador ou com permissão gravada",
    (tela) => {
      for (const papel of ["admin", "pastor", "lider_consol"] as const) {
        const gravada: PermissionMatrix = { [papel]: ["dashboard", tela] };
        expect(canSee(tela, [papel])).toBe(false);
        expect(canSee(tela, [papel], gravada)).toBe(false);
        expect(allowedScreens([papel], gravada)).not.toContain(tela);
      }
    },
  );

  it("esconder uma não leva a outra nem as telas vizinhas", () => {
    escondidas.delete("capacitacaoDestino");
    for (const papel of ["admin", "pastor"] as const) {
      expect(canSee("universidade-vida", [papel])).toBe(false);
      expect(canSee("capacitacao", [papel])).toBe(true);
      expect(allowedScreens([papel])).toEqual(
        expect.arrayContaining(["dashboard", "consolidar", "consol-individual", "g12", "central-celula"]),
      );
    }
  });
});
