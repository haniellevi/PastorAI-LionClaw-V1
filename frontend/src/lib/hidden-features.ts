/**
 * O que o painel esconde por enquanto, porque ainda não funciona no servidor.
 * Este é o único lugar que decide isso, com um nome por parte.
 *
 * Para devolver uma parte, troque `true` por `false` na linha dela. Os componentes, os
 * testes e as permissões já gravadas continuam onde estavam: ela só deixa de ser desenhada.
 * Vale para todos os papéis, inclusive o administrador.
 */
export const HIDDEN_FEATURES = {
  /** Aba Universidade da Vida e, em Consolidar, o bloco de disponibilidade dela e o "e/ou UV". */
  universidadeVida: true,
  /** Aba Capacitação Destino, em Discipular. */
  capacitacaoDestino: true,
  /** Memória privada e reset da igreja, em Hoje; exclusão do conteúdo da pessoa, em Conversas. */
  conteudoPrivado: true,
  /** Sugestões de vínculo por visita, na ficha da pessoa e na Central de Célula. */
  sugestoesPorVisita: true,
  /** Pedido de abrir célula, em Enviar. */
  pedidoAbrirCelula: true,
  /** Pedido de nomear líder, em Enviar e em Minha Célula. */
  pedidoNomearLider: true,
  /** Quadro "Pessoas e histórico" e busca de avaliação em Enviar. */
  panoramaEnviar: true,
  /** "Ajuda do painel", no alto de todas as telas. Volta com o visual do painel e o nome certo de cada tela. */
  ajudaPainel: true,
  /** "Uso de IA da igreja", no alto de todas as telas do administrador. Volta com o visual do painel. */
  usoIaIgreja: true,
};

export type HiddenFeature = keyof typeof HIDDEN_FEATURES;

declare global {
  interface Window {
    /** Só nos testes de tela: abre ou esconde uma parte sem mudar a lista acima. */
    __E2E_HIDDEN_FEATURES__?: Partial<Record<HiddenFeature, boolean>>;
  }
}

/** True enquanto a parte está escondida. */
export function isHidden(feature: HiddenFeature): boolean {
  // Só `npm run build:e2e` liga esta variável, para os testes das partes escondidas
  // continuarem rodando. No build do painel ela não existe e a lista acima manda sozinha.
  if (process.env.NEXT_PUBLIC_E2E_HIDDEN_FEATURES === "1" && typeof window !== "undefined") {
    const forced = window.__E2E_HIDDEN_FEATURES__?.[feature];
    if (forced !== undefined) return forced;
  }
  return HIDDEN_FEATURES[feature];
}
