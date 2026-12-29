"use client";

import { useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { ApiError, UncertainCellLinkError } from "@/lib/dashboard-api";

export type FirstCellLinkReview = "changed" | "uncertain";

export function firstCellLinkReviewReason(error: unknown): FirstCellLinkReview | undefined {
  if (error instanceof UncertainCellLinkError) return "uncertain";
  if (error instanceof ApiError && error.status === 409
    && "code" in error && error.code === "cell_link_changed") return "changed";
}

export function firstCellLinkErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return "Você não tem permissão para concluir este vínculo por aqui.";
    return error.message;
  }
  return "Não foi possível conectar à célula.";
}

export function useFirstCellLink(token: string | null, accountId?: string, churchId?: string) {
  const scopeKey = JSON.stringify([token, accountId, churchId]);
  const scope = useMemo(() => ({
    key: scopeKey,
    pending: new Set<string>(),
    reviews: new Map<string, FirstCellLinkReview>(),
  }), [scopeKey]);
  const activeScope = useRef<typeof scope | null>(null);
  const [, renderScope] = useReducer((revision: number) => revision + 1, 0);

  useLayoutEffect(() => {
    activeScope.current = scope;
    return () => { activeScope.current = null; };
  }, [scope]);

  return useMemo(() => ({
    isCurrent: () => activeScope.current === scope,
    reviewFor: (id: string) => scope.reviews.get(id),
    isPending: (id?: string) => id === undefined ? scope.pending.size > 0 : scope.pending.has(id),
    begin(id: string) {
      if (activeScope.current !== scope || scope.pending.has(id) || scope.reviews.has(id)) return false;
      scope.pending.add(id);
      renderScope();
      return true;
    },
    end(id: string) {
      if (scope.pending.delete(id) && activeScope.current === scope) renderScope();
    },
    block(id: string, reason: FirstCellLinkReview) {
      if (activeScope.current !== scope) return;
      scope.reviews.set(id, reason);
      renderScope();
    },
  }), [scope]);
}
