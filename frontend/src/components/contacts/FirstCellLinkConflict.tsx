"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { SessionExpiredError } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { fetchContactDetail, type ContactDetail } from "@/lib/contacts-api";
import { canSee } from "@/lib/permissions";
import { usePermissions } from "@/lib/permissions-context";
import type { FirstCellLinkReview } from "./useFirstCellLink";

export function FirstCellLinkConflict({ personId, reason, onReviewed }: {
  personId: string;
  reason: FirstCellLinkReview;
  onReviewed?: (detail: Pick<ContactDetail, "id" | "celulaId" | "celulaNome">) => boolean;
}) {
  const { token, user, expireSession } = useAuth();
  const { matrix } = usePermissions();
  const accountId = user?.appUserId;
  const churchId = user?.churchId;
  const canTransferInCentral = user && user.roles.some(role => role === "admin" || role === "pastor")
    && canSee("central-celula", user.roles, matrix);
  const [state, setState] = useState<"idle" | "reading" | "failed" | "stale" | "ready">("idle");
  const [cell, setCell] = useState<{ id: string; name: string | null } | null>(null);
  const revision = useRef(0);
  useLayoutEffect(() => {
    setState("idle");
    setCell(null);
    return () => { revision.current += 1; };
  }, [personId, token, accountId, churchId]);

  async function review() {
    if (!token || state === "reading") return;
    const request = ++revision.current;
    setState("reading");
    setCell(null);
    try {
      const detail = await fetchContactDetail(token, personId);
      if (request !== revision.current) return;
      if (detail.id !== personId || (detail.celulaId !== null
        && (typeof detail.celulaId !== "string" || !detail.celulaId.trim()))) {
        setState("failed");
        return;
      }
      if (onReviewed && !onReviewed(detail)) {
        setState("stale");
        return;
      }
      setCell(detail.celulaId ? { id: detail.celulaId, name: detail.celulaNome } : null);
      setState("ready");
    } catch (error) {
      if (request !== revision.current) return;
      if (error instanceof SessionExpiredError) expireSession();
      setState("failed");
    }
  }

  return (
    <>
      <p role="alert">
        {reason === "changed" ? "O vínculo desta pessoa mudou. A seleção anterior foi descartada."
          : "Não foi possível confirmar o resultado do vínculo. Confira o vínculo atual antes de continuar."}
      </p>
      {reason === "changed" && canTransferInCentral ? <p>Para mudar de célula, use Transferir em Gerenciar células, na Central de Célula.</p> : null}
      {state === "ready" && (
        <p role="status">
          {cell?.name ? `Vínculo atual: ${cell.name}`
            : cell ? "A ficha consultada mostra um vínculo com uma célula."
              : "A ficha consultada não informa a célula atual."}
        </p>
      )}
      {state === "failed" && <p role="alert">Não foi possível conferir o vínculo atual.</p>}
      {state === "stale" && <p role="alert">A ficha mudou durante a leitura. Confira o vínculo novamente.</p>}
      <button type="button" className="btn" disabled={!token || state === "reading"} onClick={() => void review()}>
        {state === "reading" ? "Conferindo vínculo…" : "Conferir vínculo atual"}
      </button>
    </>
  );
}
