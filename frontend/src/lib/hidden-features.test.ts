import { expect, it } from "vitest";

import { HIDDEN_FEATURES, isHidden } from "./hidden-features";

it("panoramaEnviar nasce escondido na lista única de partes escondidas", () => {
  expect(HIDDEN_FEATURES.panoramaEnviar).toBe(true);
  expect(isHidden("panoramaEnviar")).toBe(true);
});

it.each(["ajudaPainel", "usoIaIgreja"] as const)("%s nasce escondida na lista única de partes escondidas", (parte) => {
  expect(HIDDEN_FEATURES[parte]).toBe(true);
  expect(isHidden(parte)).toBe(true);
});
