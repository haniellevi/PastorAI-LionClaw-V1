import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  accountId: "f3e9829232eb12ca3142d704d9455ce2",
  worker: {
    name: "igreja12-frontend-prod",
    entrypoint: "../.open-next/worker.js",
    compatibilityDate: "2026-11-23",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    env: { ASSETS: bindings.assets() },
    observability: { enabled: false },
  },
});
