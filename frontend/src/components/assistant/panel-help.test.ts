import { describe, expect, it } from "vitest";
import { localHelpText } from "./panel-help";

describe("ajuda local", () => {
  it("aceita apenas respostas identificadas como locais", () => {
    expect(localHelpText({ resposta: "Texto da versão antiga" })).toBeNull();
    expect(localHelpText({ modo: "local", resposta: "Orientação" })).toBe("Orientação");
  });
});
