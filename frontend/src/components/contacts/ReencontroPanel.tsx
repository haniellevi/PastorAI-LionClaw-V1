"use client";

/**
 * Marca do Reencontro na ficha da pessoa (só o administrador, como no servidor).
 *
 * É ela que deixa a pessoa aparecer na escolha de líder de célula. A Avaliação de
 * aptidão, que vem logo abaixo na ficha, é registro pastoral e não libera ninguém.
 *
 * O servidor recusa marcar quem está fora da igreja, mas aceita marcar pessoa
 * arquivada, que depois ele não deixa liderar: aqui a ficha arquivada não muda.
 */
import { useState } from "react";

import { StatusPill } from "@/components/dashboard/StatusPill";
import { Dialog } from "@/components/ds/Dialog";
import { SessionExpiredError } from "@/lib/api";
import { updateContact, type Contact } from "@/lib/contacts-api";
import { ApiError } from "@/lib/dashboard-api";
import { Icon } from "@/lib/icons";

export interface ReencontroPanelProps {
  contact: Contact;
  arquivada: boolean;
  token: string;
  onExpired: () => void;
  onSaved: (updated: Contact) => void;
}

export function ReencontroPanel({ contact, arquivada, token, onExpired, onSaved }: ReencontroPanelProps) {
  // O valor pedido fica preso ao abrir: o diálogo não muda de sentido se a lista recarregar.
  const [pedido, setPedido] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const marcado = contact.aptoLider;
  const impedimento = arquivada
    ? "Pessoa arquivada. Reative a pessoa para mudar esta marca."
    : contact.semInteresse && !marcado
      ? "Pessoa fora da igreja não pode receber esta marca."
      : null;

  function fechar() {
    if (busy) return;
    setPedido(null);
    setError(null);
  }

  async function confirmar() {
    if (pedido === null) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await updateContact(token, contact.id, { aptoLider: pedido });
      setPedido(null);
      onSaved(updated);
    } catch (err) {
      if (err instanceof SessionExpiredError) onExpired();
      else setError(err instanceof ApiError ? err.message : "Não foi possível salvar a marca do Reencontro.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card card-pad" aria-label="Reencontro">
      <div className="detail-head">
        <h3>Reencontro</h3>
        <StatusPill tone={marcado ? "ok" : "muted"}>{marcado ? "Marcado" : "Não marcado"}</StatusPill>
      </div>
      <div style={{ display: "grid", gap: "var(--s3)" }}>
        <p>É esta marca que deixa a pessoa ser escolhida como líder de célula.</p>
        <p>A avaliação de aptidão, logo abaixo, é registro pastoral e não libera ninguém.</p>
        {impedimento ? (
          <p>
            <strong>{impedimento}</strong>
          </p>
        ) : (
          <button type="button" className="btn btn-block" onClick={() => setPedido(!marcado)}>
            {marcado ? "Desmarcar Reencontro" : "Marcar Reencontro"}
          </button>
        )}
      </div>

      <Dialog
        open={pedido !== null}
        onClose={fechar}
        title={pedido ? "Marcar Reencontro" : "Desmarcar Reencontro"}
        description={
          pedido
            ? `${contact.nome} fez o Reencontro? Com a marca, a pessoa aparece na escolha de líder de célula. Para ser escolhida, também precisa de acesso ativo ao painel.`
            : `${contact.nome} deixa de aparecer na escolha de líder de célula.`
        }
        footer={
          <>
            <button type="button" className="btn" onClick={fechar} disabled={busy}>
              Cancelar
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void confirmar()} disabled={busy}>
              {busy ? "Salvando…" : pedido ? "Marcar" : "Desmarcar"}
            </button>
          </>
        }
      >
        {pedido === false && contact.liderDeCelula ? (
          <p>{contact.nome} continua líder da célula atual. Sem a marca, a pessoa não pode ser escolhida de novo.</p>
        ) : null}
        {error ? (
          <div className="error-banner" role="alert">
            <Icon name="alert" />
            <span>{error}</span>
          </div>
        ) : null}
      </Dialog>
    </section>
  );
}
