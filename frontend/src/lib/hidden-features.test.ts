import { expect, it } from "vitest";

import { HIDDEN_FEATURES, isHidden } from "./hidden-features";

it("panoramaEnviar nasce escondido na lista única de partes escondidas", () => {
  expect(HIDDEN_FEATURES.panoramaEnviar).toBe(true);
  expect(isHidden("panoramaEnviar")).toBe(true);
});
