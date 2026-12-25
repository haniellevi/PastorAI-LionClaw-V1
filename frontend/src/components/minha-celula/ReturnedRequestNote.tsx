import { DsBanner } from "@/components/ds/Banner";
import type { CellRequest } from "@/lib/cell-requests-api";

/** Topo do formulário de um pedido devolvido: o que a Central escreveu e o aviso de quem não é da célula. */
export function ReturnedRequestNote({
  request,
  citesOutsider,
}: {
  request: CellRequest;
  /** Alguém citado no pedido não está na célula hoje. Continua escolhido até o líder trocar. */
  citesOutsider: boolean;
}) {
  return (
    <>
      {request.observacao_central ? (
        <DsBanner kind="info">
          <strong>Observação da Central:</strong> {request.observacao_central}
        </DsBanner>
      ) : null}
      {citesOutsider ? (
        <DsBanner kind="warning">
          Este pedido cita alguém que não está na sua célula. Confira antes de reenviar.
        </DsBanner>
      ) : null}
    </>
  );
}
