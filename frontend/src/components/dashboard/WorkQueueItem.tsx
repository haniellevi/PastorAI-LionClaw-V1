/**
 * work-queue-item — item da fila pastoral (estados pending/resolving/resolved).
 * Renderiza por tipo (visitante/atendimento/relatorio/conectar_celula/fonovisita)
 * com ações diretas: assumir, atribuir, concluir, anotação interna, conectar à
 * célula e (re)agendar fonovisita. As ações são delegadas ao painel via callbacks.
 *
 * Gate 7 (Diamante Lapidado): linha contínua (não card) com avatar circular do
 * tipo, prazo com ícone+texto (nunca só cor), ação PRINCIPAL do tipo como
 * botão primário e secundárias como botões textuais quietos. Nenhuma ação foi
 * removida nem mudou de callback/condição:
 *  - visitante/conectar_celula → principal: Conectar à célula quando a
 *                                capacidade explícita permite;
 *  - fonovisita               → principal: Fonovisita (mesma semântica — não
 *                                remove a pendência atual);
 *  - atendimento/relatorio    → principal: Assumir;
 *  - Assumir segue presente em todos os tipos; Anotação só aparece quando a
 *    capacidade por item veio confirmada pelo servidor; Atribuir e Concluir
 *    dependem da capacidade explícita recebida do painel.
 */
import { DsButton } from "@/components/ds/Button";
import { Icon, type IconKey } from "@/lib/icons";
import type { WorkItem } from "@/lib/dashboard-api";

import { DeadlineBadge } from "./DeadlineBadge";

/** Ícone + classe de cor por tipo de item (avatar circular da linha). */
const TYPE_VISUAL: Record<string, { icon: IconKey; cls: "v" | "h" | "r" }> = {
  visitante: { icon: "user", cls: "v" },
  conectar_celula: { icon: "user", cls: "v" },
  atendimento: { icon: "chat", cls: "h" },
  relatorio: { icon: "document", cls: "r" },
  fonovisita: { icon: "phone", cls: "v" },
};

const DEFAULT_VISUAL = { icon: "alert" as IconKey, cls: "h" as const };

/** Só letras e números, sem acento e com um espaço em cada ponta, para comparar por palavra inteira. */
const words = (text: string) =>
  ` ${text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;

/** Título da pendência com o nome da pessoa, quando o próprio título ainda não o traz. */
export function workItemTitle({ titulo, pessoaNome }: WorkItem): string {
  // O servidor grava este título sem acento, e o aviso de atraso o repete.
  const title = titulo.replace("Conectar nova decisao a uma celula", "Conectar nova decisão a uma célula");
  const nome = pessoaNome?.trim();
  if (!nome || words(title).includes(words(nome))) return title;
  return `${title} · ${nome}`;
}

// Duas escritas do mesmo aviso: a antiga, sem acento e com travessão, e a que o banco grava hoje.
const DECISION_CONTEXT = /^Decis[aã]o [0-9a-f-]{36} \(visitante\)(?: —|,) conectar em at[eé] 24h$/;
const DELAY_CONTEXT =
  /^SLA (relatorio|conexao|fonovisita) sem resposta do líder \((?:work_queue|consolidacao):[0-9a-f-]{36}\)$/;
const DELAY_KIND: Record<string, string> = { relatorio: "relatório", conexao: "conexão" };

/**
 * Contexto da pendência em palavras, sem o código que o servidor grava junto.
 * Só para exibir: o painel acha os avisos ligados à pendência pelo valor gravado.
 * Texto de outro formato volta inteiro.
 */
function workItemContext(contexto: string): string {
  return contexto
    .replace(DECISION_CONTEXT, "Decisão de visitante. Conectar em até 24h")
    .replace(DELAY_CONTEXT, (_, kind: string) => `SLA ${DELAY_KIND[kind] ?? kind} sem resposta do líder`);
}

export interface WorkQueueItemProps {
  item: WorkItem;
  /** Ênfase preenchida reservada à primeira tarefa visível. */
  priority?: boolean;
  now: number;
  /** Nome do responsável atual, resolvido pela equipe (ou null). */
  responsibleName: string | null;
  /** Capacidade já resolvida pelo painel; o item não infere papéis. */
  canLinkCell: boolean;
  /** Capacidade de atribuir itens da fila, já resolvida pelo painel. */
  canAssignQueue: boolean;
  /** Pode tirar a pendência de quem está com ela e passar a outra pessoa (pastor ou administrador). */
  canReassign: boolean;
  /** Pode concluir este item, já resolvido pelo painel (responsável, pastor ou administrador). */
  canResolve: boolean;
  /** Desabilita ações enquanto uma requisição do item está em curso. */
  busy?: boolean;
  /** Marca a saída animada (resolved) antes da remoção da lista. */
  resolving?: boolean;
  /** Aviso de concorrência exibido sob o item ("já tratado por <usuário>"). */
  conflict?: string | null;
  onAssume: (item: WorkItem) => void;
  onAssign: (item: WorkItem) => void;
  onMessage: (item: WorkItem) => void;
  onLinkCell: (item: WorkItem) => void;
  onFonovisita: (item: WorkItem) => void;
  onResolve: (item: WorkItem) => void;
}

export function WorkQueueItem({
  item,
  priority = true,
  now,
  responsibleName,
  canLinkCell,
  canAssignQueue,
  canReassign,
  canResolve,
  busy = false,
  resolving = false,
  conflict = null,
  onAssume,
  onAssign,
  onMessage,
  onLinkCell,
  onFonovisita,
  onResolve,
}: WorkQueueItemProps) {
  const visual = TYPE_VISUAL[item.tipo] ?? DEFAULT_VISUAL;
  const title = workItemTitle(item);
  const isLinkCellItem =
    item.tipo === "visitante" || item.tipo === "conectar_celula";
  const showLinkCellAction = canLinkCell && isLinkCellItem;
  const isFonovisita = item.tipo === "fonovisita";
  const deadlinePrefix = isFonovisita ? "fonovisita" : "prazo";
  const assumido = item.status === "assumido";
  // Ação principal do TIPO: Conectar à célula > Fonovisita > Assumir.
  const assumeIsPrimary = !showLinkCellAction && !isFonovisita;
  const reassign = canReassign && item.responsavelId !== null;

  return (
    <div
      className={`dh-item${resolving ? " resolving" : ""}`}
      data-q={item.id}
      data-kind={visual.cls}
      data-state={resolving ? "resolving" : "pending"}
      role="listitem"
    >
      <span className={`dh-avatar ${visual.cls}`} aria-hidden="true">
        <Icon name={visual.icon} />
      </span>

      <div className="dh-item-body">
        <strong className="dh-item-title">{title}</strong>
        {item.contexto ? <div className="dh-item-meta">{workItemContext(item.contexto)}</div> : null}
        <div className="dh-item-line">
          {responsibleName ? (
            <span className="dh-item-resp">
              {assumido ? "Em atendimento por" : "Responsável"}: {responsibleName}
            </span>
          ) : null}
          <DeadlineBadge prazo={item.prazo} now={now} prefix={deadlinePrefix} />
        </div>
        {conflict ? (
          <div className="dh-item-conflict" role="alert">
            <Icon name="alert" />
            {conflict}
          </div>
        ) : null}
      </div>

      <div className="dh-item-actions">
        {showLinkCellAction ? (
          <DsButton
            variant={priority ? "primary" : "secondary"}
            disabled={busy}
            aria-busy={busy || undefined}
            aria-label={`Conectar à célula: ${title}`}
            onClick={() => onLinkCell(item)}
          >
            <Icon name="link" />
            <span>Conectar à célula</span>
          </DsButton>
        ) : null}

        {isFonovisita ? (
          <DsButton
            variant={priority ? "primary" : "secondary"}
            disabled={busy}
            aria-busy={busy || undefined}
            aria-label={`Fonovisita: ${title}`}
            onClick={() => onFonovisita(item)}
          >
            <Icon name="phone" />
            <span>Fonovisita</span>
          </DsButton>
        ) : null}

        {assumeIsPrimary ? (
          <DsButton
            variant={priority ? "primary" : "secondary"}
            disabled={busy || assumido}
            aria-busy={busy || undefined}
            aria-label={`${assumido ? "Assumido" : "Assumir"}: ${title}`}
            onClick={() => onAssume(item)}
          >
            {assumido ? "Assumido" : "Assumir"}
          </DsButton>
        ) : null}

        {canResolve ? (
          <DsButton
            variant="secondary"
            disabled={busy}
            aria-busy={busy || undefined}
            aria-label={`Concluir: ${title}`}
            onClick={() => onResolve(item)}
          >
            Concluir
          </DsButton>
        ) : null}

        {!assumeIsPrimary || canAssignQueue || item.canMessage ? (
          <details className="action-disclosure dh-item-more">
            <summary>{[
              !assumeIsPrimary ? "Assumir" : "",
              canAssignQueue ? (reassign ? "Trocar responsável" : "Atribuir") : "",
              item.canMessage ? "Registrar anotação" : "",
            ].filter(Boolean).join(" ou ")}<span className="sr-only">: {title}</span></summary>
            <div className="action-disclosure-body">
              {!assumeIsPrimary ? (
                <DsButton
                  variant="tertiary"
                  disabled={busy || assumido}
                  aria-busy={busy || undefined}
                  aria-label={`${assumido ? "Assumido" : "Assumir"}: ${title}`}
                  onClick={() => onAssume(item)}
                >
                  {assumido ? "Assumido" : "Assumir"}
                </DsButton>
              ) : null}
              {canAssignQueue ? (
                <DsButton
                  variant="tertiary"
                  disabled={busy}
                  aria-busy={busy || undefined}
                  aria-label={`${reassign ? "Trocar" : "Atribuir"} responsável: ${title}`}
                  onClick={() => onAssign(item)}
                >
                  {reassign ? "Trocar responsável" : "Atribuir"}
                </DsButton>
              ) : null}
              {item.canMessage ? (
                <DsButton
                  variant="tertiary"
                  disabled={busy}
                  aria-busy={busy || undefined}
                  aria-label={`Registrar anotação interna: ${title}`}
                  onClick={() => onMessage(item)}
                >
                  Anotação
                </DsButton>
              ) : null}
            </div>
          </details>
        ) : null}
      </div>
    </div>
  );
}
