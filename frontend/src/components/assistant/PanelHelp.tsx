"use client";

import { useState, type FormEvent } from "react";

import { authedFetch } from "@/lib/dashboard-api";

import { localHelpText } from "./panel-help";

export function PanelHelp({ token, churchId }: { token: string; churchId: string }) {
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !question.trim()) return;
    setBusy(true);
    setAnswer(null);
    try {
      const response = await authedFetch(token, "/assistant/local", {
        method: "POST",
        body: JSON.stringify({ tenantId: churchId, texto: question.trim() }),
      });
      const text = response.ok ? localHelpText(await response.json()) : null;
      setAnswer(text ?? "Ajuda indisponível no momento.");
    } catch {
      setAnswer("Ajuda indisponível no momento.");
    } finally {
      setQuestion("");
      setBusy(false);
    }
  }

  return (
    <details>
      <summary>Ajuda do painel</summary>
      <p>Encontre telas do painel. A ajuda não executa ações.</p>
      <form onSubmit={ask}>
        <label>
          O que você quer encontrar?
          <input value={question} maxLength={2000} disabled={busy}
            onChange={(event) => setQuestion(event.target.value)} />
        </label>
        <button disabled={busy || !question.trim()}>Perguntar</button>
      </form>
      <p role="status">{busy ? "Buscando orientação…" : answer ?? ""}</p>
    </details>
  );
}
