"use client";

/**
 * decision-modal — modal de "Lançar decisão por Jesus" (US-37/40).
 * Usado por #consolidar e #consol-individual. Escolhe o vínculo da pessoa:
 *
 *  - célula (fluxo A): quem já participa de célula. Registra a decisão e abre a
 *    consolidação sem responsável (convite em "Aceite da fonovisita"). Exige uma
 *    célula com líder; SEM célula disponível o fluxo A fica BLOQUEADO e o modal
 *    sugere o fluxo visitante.
 *  - visitante (fluxo B): sem vínculo. A consolidação abre prazo de 24h
 *    (deadline-badge) para conectar a pessoa a uma célula. Essa pendência
 *    fecha com o vínculo.
 *
 * Nos dois fluxos a fonovisita entra na fila. Ela nasce sem prazo gravado, e a
 * fila não mostra nenhum: a janela não promete um.
 *
 * Estados: closed · celula-flow · visitante-flow. O submit envia para
 * api-launch-decision (launchDecision) via callback do painel.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { PaginatedLookup } from "@/components/lookups/PaginatedLookup";
import { fetchCellLookupPage, fetchContactLookupPage, type CellLookup, type ContactLookup } from "@/lib/lookup-api";
import { fetchContactDetail } from "@/lib/contacts-api";
import { SessionExpiredError } from "@/lib/api";
import { Dialog as DsDialog } from "@/components/ds/Dialog";
import { Button } from "@/components/ui/Button";
import type { CellSummary } from "@/lib/cells-api";
import type { Contact } from "@/lib/contacts-api";
import type { DecisionVinculo, LaunchDecisionInput } from "@/lib/consolidacao-api";
import { Icon } from "@/lib/icons";

const ORIGENS = [
  "Culto de domingo",
  "Célula",
  "Evento / cruzada",
  "Conversa no WhatsApp",
  "Visita / fonovisita",
] as const;

import "../contacts/people-ux-v2.css";

export interface DecisionModalProps {
  /** Pessoas elegíveis para lançar a decisão. */
  contacts: Contact[];
  token?: string | null;
  onSessionExpired?: () => void;
  /** Células disponíveis (apenas ativas com líder entram no fluxo A). */
  cells: CellSummary[];
  /** Pré-seleção da pessoa (ex.: abrir a partir de um item da fila). */
  defaultPessoaId?: string | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (input: LaunchDecisionInput) => void;
}

export function DecisionModal({
  contacts,
  token,
  onSessionExpired,
  cells,
  defaultPessoaId,
  busy,
  error,
  onClose,
  onSubmit,
}: DecisionModalProps) {
  const [lookupPessoa,setLookupPessoa] = useState<ContactLookup | null>(() => contacts.find(person => person.id === defaultPessoaId) ?? null);
  const [lookupCell,setLookupCell] = useState<CellLookup | null>(null);
  const [lookupError,setLookupError] = useState<string | null>(null);
  const defaultRequest = useRef<string | null>(null);
  const selectionVersion = useRef(0);
  const loadPeople = useCallback((q: string,page: number,signal: AbortSignal) => fetchContactLookupPage(token!,{q,page,signal}),[token]);
  const loadCells = useCallback((q: string,page: number,signal: AbortSignal) => fetchCellLookupPage(token!,{q,page,signal}),[token]);
  useEffect(() => {
    if (!token || !defaultPessoaId || defaultRequest.current === defaultPessoaId) return;
    defaultRequest.current = defaultPessoaId;
    if (lookupPessoa?.id === defaultPessoaId) return;
    const version = selectionVersion.current;
    let active = true;
    void fetchContactDetail(token,defaultPessoaId).then(person => { if (active && version === selectionVersion.current) setLookupPessoa(person); }).catch(error => { if (!active) return; if(error instanceof SessionExpiredError) onSessionExpired?.(); else setLookupError("Não foi possível confirmar a pessoa selecionada."); });
    return () => { active = false; };
  },[token,defaultPessoaId,lookupPessoa?.id,onSessionExpired]);
  const [pessoaId, setPessoaId] = useState(defaultPessoaId ?? "");
  const [origem, setOrigem] = useState<string>(ORIGENS[0]);
  const [vinculo, setVinculo] = useState<DecisionVinculo>("celula");
  const [celulaId, setCelulaId] = useState("");
  const [touched, setTouched] = useState(false);

  const availableCells = useMemo(
    () => cells.filter((c) => c.ativo && c.liderId),
    [cells],
  );
  const noCellAvailable = !token && availableCells.length === 0;

  // Fluxo A bloqueado quando não há célula disponível para vincular.
  const celulaFlowBlocked = vinculo === "celula" && noCellAvailable;

  const pessoaError = touched && !(token ? lookupPessoa : pessoaId) ? "Selecione a pessoa." : undefined;
  const celulaError =
    touched && vinculo === "celula" && !celulaFlowBlocked && !(token ? lookupCell : celulaId)
      ? "Selecione a célula que a pessoa participa."
      : undefined;

  const canSubmit =
    Boolean(token ? lookupPessoa : pessoaId) &&
    !celulaFlowBlocked &&
    (vinculo === "visitante" || Boolean(token ? lookupCell?.ativo && lookupCell.liderId : celulaId));

  const submit = () => {
    setTouched(true);
    if (busy || !canSubmit) return;
    onSubmit({
      pessoa: token ? lookupPessoa!.id : pessoaId,
      origem,
      vinculo,
      celulaId: vinculo === "celula" ? (token ? lookupCell!.id : celulaId || null) : null,
    });
  };

  return (
    // W5A: shell manual → DsDialog (Esc/trap/backdrop/retorno de foco do
    // primitive); fechar bloqueado enquanto salva, como nas waves anteriores.
    <DsDialog
      className="people-ux-dialog"
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      title="Lançar decisão por Jesus"
      description="Escolha a pessoa, a origem e o vínculo para registrar a decisão e iniciar o acompanhamento."
    >
        <form
          className="modal-form"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          {lookupError ? <p role="alert">{lookupError}</p> : null}
          {error ? (
            <div className="error-banner" role="alert">
              <Icon name="alert" />
              <span>{error}</span>
            </div>
          ) : null}

          <div className="row">
            <div className={`field${pessoaError ? " invalid" : ""}`}>
              <label htmlFor="dec-pessoa">Pessoa</label>
              {token ? <PaginatedLookup<ContactLookup> loadPage={loadPeople} selected={lookupPessoa} onSelect={person => { selectionVersion.current += 1; setLookupPessoa(person); setLookupError(null); }} label="Buscar pessoa" inputId="dec-person-search" getLabel={person => person.nome} getDescription={person => person.telefone} disabled={busy} onSessionExpired={onSessionExpired} /> : <select
                id="dec-pessoa"
                disabled={busy}
                aria-describedby={pessoaError ? "dec-pessoa-error" : undefined}
                value={pessoaId}
                onChange={(e) => setPessoaId(e.target.value)}
                aria-invalid={pessoaError ? true : undefined}
              >
                <option value="">Selecione um contato…</option>
                {contacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.nome}
                  </option>
                ))}
              </select>}
              {pessoaError ? (
                <div id="dec-pessoa-error" className="err" role="alert">
                  {pessoaError}
                </div>
              ) : null}
            </div>
            <div className="field">
              <label htmlFor="dec-origem">Origem da decisão</label>
              <select
                id="dec-origem"
                disabled={busy}
                value={origem}
                onChange={(e) => setOrigem(e.target.value)}
              >
                {ORIGENS.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <fieldset className="choice-field" disabled={busy}>
            <legend>Vínculo da pessoa</legend>
            <div className="choice">
              <label className={vinculo === "celula" ? "on" : undefined}>
                <input
                  type="radio"
                  name="dec-vinculo"
                  value="celula"
                  checked={vinculo === "celula"}
                  onChange={() => setVinculo("celula")}
                />
                <span className="ct">
                  <Icon name="consolidar" />
                  Já participa de célula
                </span>
                <span className="cs">
                  Registra a decisão e abre a consolidação, ainda sem responsável.
                </span>
              </label>
              <label className={vinculo === "visitante" ? "on" : undefined}>
                <input
                  type="radio"
                  name="dec-vinculo"
                  value="visitante"
                  checked={vinculo === "visitante"}
                  onChange={() => setVinculo("visitante")}
                />
                <span className="ct">
                  <Icon name="user" />
                  Visitante sem vínculo
                </span>
                <span className="cs">
                  Consolidação lança e abre prazo de 24h para conectar a uma célula.
                </span>
              </label>
            </div>
          </fieldset>

          {vinculo === "celula" && !celulaFlowBlocked ? (
            <div className={`field${celulaError ? " invalid" : ""}`} style={{ margin: "var(--s4) 0 0" }}>
              <label htmlFor="dec-celula">Célula que participa</label>
              {token ? <PaginatedLookup<CellLookup> loadPage={loadCells} selected={lookupCell} onSelect={setLookupCell} label="Buscar célula" inputId="dec-cell-search" getLabel={cell => cell.nome} getDescription={cell => !cell.ativo ? "Inativa" : !cell.liderId ? "Sem líder" : "Ativa · com líder"} isDisabled={cell => !cell.ativo || !cell.liderId} disabled={busy} onSessionExpired={onSessionExpired} /> : <select
                id="dec-celula"
                disabled={busy}
                aria-describedby={celulaError ? "dec-celula-error" : undefined}
                value={celulaId}
                onChange={(e) => setCelulaId(e.target.value)}
                aria-invalid={celulaError ? true : undefined}
              >
                <option value="">Selecione a célula…</option>
                {availableCells.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.nome}
                  </option>
                ))}
              </select>}
              {celulaError ? (
                <div id="dec-celula-error" className="err" role="alert">
                  {celulaError}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="flow-note">
            <Icon name={celulaFlowBlocked ? "alert" : "clock"} />
            <span>
              {celulaFlowBlocked ? (
                <>
                  Nenhuma célula ativa com líder disponível. O fluxo de célula fica
                  bloqueado. Use <strong>Visitante sem vínculo</strong>: a consolidação
                  abre prazo de 24h para conectar a pessoa assim que houver célula.
                </>
              ) : vinculo === "celula" ? (
                <>
                  Ao lançar, a decisão fica registrada e a pessoa fica sem responsável,
                  sem prazo para conectar à célula. A fonovisita entra na fila.
                  Próximo passo: em <strong>Aceite da fonovisita</strong>,
                  toque em <strong>Atualizar convites</strong> e convide alguém.
                </>
              ) : (
                <>
                  Ao lançar esta decisão, a consolidação começa com prazo de 24h
                  para conectar a pessoa a uma célula. A fonovisita também entra na
                  fila. Atrasos são escalados. A pendência de célula
                  fecha pelo botão <strong>Vincular célula</strong>, no cadastro da pessoa.
                </>
              )}
            </span>
          </div>

          <div className="modal-foot">
            <button type="button" className="btn btn-sm" onClick={onClose} disabled={busy}>
              Cancelar
            </button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={busy}
              loadingText="Lançando…"
              disabled={!canSubmit}
              aria-disabled={!canSubmit || undefined}
              title={
                celulaFlowBlocked
                  ? "Sem célula disponível: use o fluxo visitante."
                  : undefined
              }
            >
              <Icon name="check" />
              <span>Lançar decisão</span>
            </Button>
          </div>
        </form>
    </DsDialog>
  );
}
