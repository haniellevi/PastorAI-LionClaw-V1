"use client";

import { useState } from "react";

import { authedFetch } from "@/lib/dashboard-api";

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function ChurchAiUsage({ token, churchId }: { token: string; churchId: string }) {
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  async function load() {
    setBusy(true);
    setStatus("Consultando uso…");
    try {
      const response = await authedFetch(token, "/igreja/uso-ia", {
        cache: "no-store",
        headers: { "X-Igreja-Id": churchId },
      });
      const data = response.ok ? await response.json() : null;
      if (!data || !validCount(data.registros) ||
          !validCount(data.tokensEntrada) || !validCount(data.tokensSaida)) {
        setStatus("Uso indisponível no momento.");
        return;
      }
      setStatus(`${data.registros} registros. Unidades de texto: ${data.tokensEntrada} de entrada, ${data.tokensSaida} de saída.`);
    } catch {
      setStatus("Uso indisponível no momento.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <details>
      <summary>Uso de IA da igreja</summary>
      <p>Quantidades registradas nos últimos sete dias.</p>
      <button type="button" disabled={busy} onClick={() => void load()}>Consultar uso</button>
      <p role="status">{status}</p>
    </details>
  );
}
