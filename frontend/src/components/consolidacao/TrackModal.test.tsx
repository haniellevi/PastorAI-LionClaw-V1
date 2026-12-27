// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Contact } from "@/lib/contacts-api";

const estado = vi.hoisted(() => ({ escondidas: new Set<string>(["universidadeVida"]) }));

vi.mock("@/lib/hidden-features", () => ({
  isHidden: (parte: string) => estado.escondidas.has(parte),
}));

import { TrackModal } from "./TrackModal";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const contato: Contact = {
  id: "p-1",
  nome: "Pessoa Exemplo",
  telefone: "5500000000000",
  email: null,
  genero: null,
  tipo: "membro",
  etapa: "consolidar",
  subetapa: "consolidado",
  acompanhamento: "consolidado",
  semInteresse: false,
  semInteresseMotivo: null,
  presencasCelula: 0,
  aceitouJesus: true,
  celulaId: null,
  liderId: null,
  aptoLider: false,
  liderDeCelula: false,
  arquivada: false,
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  estado.escondidas = new Set(["universidadeVida"]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function renderConcluida() {
  await act(async () =>
    root.render(
      <TrackModal
        contact={contato}
        session={{
          consolidacaoId: "c-1",
          pessoaId: contato.id,
          responsavelId: "u-1",
          vinculo: "celula",
          prazoConexao: null,
          confirmedStages: ["boas_vindas", "fonovisita", "visita_celula"],
          concluida: true,
        }}
        selfId="u-1"
        consolidadorName="Consolidador Exemplo"
        now={Date.now()}
        busy={false}
        error={null}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        onConclude={vi.fn()}
      />,
    ),
  );
}

it("com Universidade da Vida escondida, conclusão no TrackModal não cita a Universidade da Vida", async () => {
  await renderConcluida();
  const nota = document.body.querySelector(".lock-note")?.textContent?.replace(/\s+/g, " ").trim();
  expect(nota).toBe("Consolidação concluída no registro.");
  expect(document.body.textContent).not.toContain("Universidade da Vida");
});

it("quando Universidade da Vida volta, TrackModal volta a citar a gestão de turmas", async () => {
  estado.escondidas.clear();
  await renderConcluida();
  const nota = document.body.querySelector(".lock-note")?.textContent?.replace(/\s+/g, " ").trim();
  expect(nota).toBe("Consolidação concluída no registro. A gestão de turmas da Universidade da Vida ainda está indisponível.");
});
