export function localHelpText(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  if (!("modo" in payload) || payload.modo !== "local") return null;
  return "resposta" in payload && typeof payload.resposta === "string"
    ? payload.resposta
    : null;
}
