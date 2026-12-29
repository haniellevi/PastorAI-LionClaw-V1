import { useLayoutEffect, useRef } from "react";

/** Invalida respostas pendentes ao trocar de sessão ou de célula, ou ao fechar o formulário. */
export function useRequestFormScope(editorContext: string | undefined, cellId?: string) {
  const generation = useRef(0);
  useLayoutEffect(() => () => {
    generation.current += 1;
  }, [editorContext, cellId]);
  return generation;
}
