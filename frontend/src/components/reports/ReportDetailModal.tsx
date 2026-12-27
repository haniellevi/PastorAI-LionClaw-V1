"use client";

import "../cells/operations-ux-v2.css";

/**
 * Detalhe de um relatório de reunião de célula (api-reports). Modal somente
 * leitura aberto pela ação "Ver" em #relatorios.
 *
 * Reunião sem relatório enviado (pendente/atrasado) não tem números — mostramos
 * o estado, a célula e a data, sem inventar valores. NÃO existe campo de origem:
 * o relatório é enviado pelo líder no painel, então qualquer rótulo fixo de
 * "WhatsApp" seria falso.
 */
import { CoveragePill } from "./WeeklyCoverage";
import type { MeetingStatus } from "@/lib/weekly-coverage-api";
import { Dialog as DsDialog } from "@/components/ds/Dialog";
import { Icon } from "@/lib/icons";
import { formatMeetingDate, isReceived, type ReportItem } from "@/lib/reports-api";

function fmtOferta(value: number | null): string {
  if (value == null) return "—";
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

export function ReportDetailModal({
  report,
  onClose,
  coverageStatus,
  divergent = false,
}: {
  report: ReportItem;
  onClose: () => void;
  coverageStatus?: MeetingStatus;
  divergent?: boolean;
}) {
  const recebido = isReceived(report);

  // Somente-leitura: fechar sem restrição (Esc/backdrop/botão do DsDialog).
  return (
    <DsDialog className="ops-dialog" open onClose={onClose} title={`Relatório — ${report.celulaNome ?? "Célula"}`}>
      <div className="modal-form ops-dialog">
        <div className="detail-head">
          <div>
            <h3>{report.celulaNome ?? "Célula"}</h3>
            <div className="sub mono">Reunião de {formatMeetingDate(report.dataReuniao)}</div>
          </div>
          {divergent ? <span className="pill muted">Situação divergente</span> : <CoveragePill status={coverageStatus ?? (recebido ? "enviado" : undefined)} />}
        </div>

        {divergent ? (
          <p>As consultas retornaram situações diferentes. Atualize para conferir.</p>
        ) : recebido ? (
          <dl className="detail-list">
            <div>
              <dt>Presentes</dt>
              <dd className="num">{report.presentes ?? "—"}</dd>
            </div>
            <div>
              <dt>Visitantes</dt>
              <dd className="num">{report.visitantes ?? "—"}</dd>
            </div>
            <div>
              <dt>Decisões</dt>
              <dd className="num">{report.decisoes ?? "—"}</dd>
            </div>
            <div>
              <dt>Oferta</dt>
              <dd className="num">{fmtOferta(report.oferta)}</dd>
            </div>
            <div>
              <dt>Data da reunião</dt>
              <dd>{formatMeetingDate(report.dataReuniao)}</dd>
            </div>
          </dl>
        ) : coverageStatus === "enviado" || coverageStatus === "cancelada" ? (
          <p className="sub">Conteúdo do relatório indisponível nesta consulta.</p>
        ) : (
          <div className="empty-state" style={{ padding: "var(--s5)" }}>
            <Icon name="clock" />
            <p>
              <strong>Relatório ainda não enviado.</strong> O líder envia o
              relatório desta reunião pelo painel Minha Célula.
            </p>
          </div>
        )}

        {!divergent && report.observacoes ? (
          <div className="field" style={{ marginBottom: 0 }}>
            <label>Observações</label>
            <p className="sub" style={{ color: "var(--muted)" }}>{report.observacoes}</p>
          </div>
        ) : null}
      </div>
    </DsDialog>
  );
}
