"use client";

/**
 * conversation-thread — coluna direita do inbox (estados ia-active/human/waiting).
 * Mostra cabeçalho do contato, banner de controle (IA × humano), o histórico
 * disponível e o compositor de resposta humana.
 *
 * Ações de handoff (US-12/US-13):
 *  - "Assumir (pausar IA)" → POST handoff {to: human};
 *  - "Devolver para a IA"  → POST handoff {to: ia}.
 * Quando outro humano já detém a conversa, o controle reflete o `assumidoPor`
 * real (conflito) e o botão de assumir fica indisponível.
 *
 * Degradação (banner): com o WhatsApp offline/reconectando, o envio é desativado.
 * O histórico completo é carregado do backend (GET /conversations/{id}/messages)
 * e cada mensagem exibe data/hora (dia da semana, data e hora).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { StatusPill } from "@/components/dashboard/StatusPill";
import { DsBanner } from "@/components/ds/Banner";
import { DsButton } from "@/components/ds/Button";
import { DsIconButton } from "@/components/ds/IconButton";
import { isInternalNote, isPastoralProtected, PASTORAL_PROTECTED, type ChatMessage, type Conversation } from "@/lib/conversations-api";
import { Icon } from "@/lib/icons";

import {
  type AgentAvailability,
  contactAvatar,
  conversationPill,
  displayName,
  effectiveEstado,
  iaPausadaSemInteresse,
  maskPhone,
  messageStamp,
  messageTime,
  tipoMarker,
} from "./conversation-format";

interface ThreadCopy {
  bannerClass: "active" | "human";
  bannerText: string;
}

function threadCopy(
  estado: "ia" | "humano" | "aguardando",
  paused: boolean,
  agentAvailability: AgentAvailability,
): ThreadCopy {
  if (estado === "humano") {
    return {
      bannerClass: "human",
      bannerText:
        "Atendimento sob controle humano. A IA está pausada nesta conversa.",
    };
  }
  // "Sem interesse": a IA já está suspensa no backend para este contato.
  if (paused) {
    return {
      bannerClass: "human",
      bannerText:
        "A IA está pausada para este contato (sem interesse). Nenhuma resposta automática será enviada.",
    };
  }
  if (estado === "ia" && agentAvailability === "paused_by_church") {
    return {
      bannerClass: "human",
      bannerText:
        "O agente está pausado pela igreja. Nenhuma resposta automática será enviada.",
    };
  }
  if (estado === "ia" && agentAvailability === "unknown") {
    return {
      bannerClass: "human",
      bannerText:
        "Não foi possível confirmar o estado global do agente. Nenhuma atividade automática é presumida.",
    };
  }
  if (estado === "aguardando") {
    return {
      bannerClass: "human",
      bannerText:
        "Atendimento aguardando ação humana. A IA não responderá enquanto estiver pausada.",
    };
  }
  return {
    bannerClass: "active",
    bannerText:
      "A IA só responde aos telefones da equipe da igreja. Se esta pessoa precisa de resposta, assuma o atendimento.",
  };
}

/** Ícone do anexo pela MIME (imagem · áudio · documento genérico). */
function attachIcon(mime: string): "image" | "document" | "mic" {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "mic";
  return "document";
}

/** Escolhe um mimetype de áudio suportado pelo MediaRecorder (ou undefined). */
function pickAudioMime(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/ogg;codecs=opus",
    "audio/webm",
    "audio/mp4",
  ];
  for (const c of candidates) {
    if (MediaRecorder.isTypeSupported?.(c)) return c;
  }
  return undefined;
}

/** Extensão do arquivo de áudio a partir do mimetype gravado. */
function audioExt(mime: string): string {
  if (mime.includes("ogg")) return "ogg";
  if (mime.includes("mp4")) return "m4a";
  return "webm";
}

/** m:ss para o cronômetro da gravação. */
function fmtSecs(total: number): string {
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Corpo de uma mensagem: texto puro ou mídia (imagem/arquivo/áudio). */
function MessageBody({ m }: { m: ChatMessage }) {
  if (isPastoralProtected(m)) return (
    <div role="note" aria-label={PASTORAL_PROTECTED}>
      <strong>{PASTORAL_PROTECTED}</strong>
      <p>O conteúdo está restrito aos destinatários autorizados. Encaminhe o atendimento ao pastor.</p>
    </div>
  );
  if (m.mediaPending) return <span className="msg-media-na">Carregando mídia…</span>;
  if (m.tipo === "imagem") {
    return (
      <>
        {m.mediaUrl ? (
          <a
            href={m.mediaUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="msg-img-link"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={m.mediaUrl} alt={m.texto ?? "Imagem"} className="msg-img" loading="lazy" decoding="async" width={320} height={240} style={{ objectFit: "contain" }} />
          </a>
        ) : (
          <span className="msg-media-na">
            <Icon name="image" /> Imagem indisponível
          </span>
        )}
        {m.texto ? <span className="msg-caption">{m.texto}</span> : null}
      </>
    );
  }

  if (m.tipo === "audio") {
    return (
      <>
        {m.mediaUrl ? (
          // eslint-disable-next-line jsx-a11y/media-has-caption
          <audio controls preload="none" src={m.mediaUrl} className="msg-audio" />
        ) : (
          <span className="msg-media-na">
            <Icon name="alert" /> Áudio indisponível
          </span>
        )}
        {m.texto ? <span className="msg-caption">{m.texto}</span> : null}
      </>
    );
  }

  if (m.tipo === "arquivo") {
    return (
      <>
        {m.mediaUrl ? (
          <a
            href={m.mediaUrl}
            download={m.mediaNome ?? undefined}
            target="_blank"
            rel="noopener noreferrer"
            className="msg-file"
          >
            <Icon name="document" />
            <span className="msg-file-name">{m.mediaNome ?? "Arquivo"}</span>
            <Icon name="download" />
          </a>
        ) : (
          <span className="msg-media-na">
            <Icon name="alert" /> Arquivo indisponível
          </span>
        )}
        {m.texto ? <span className="msg-caption">{m.texto}</span> : null}
      </>
    );
  }

  return <>{m.texto ?? ""}</>;
}

interface AudioRecordingCycle {
  generation: number;
  conversationId: string;
  context: object | null;
  stream: MediaStream | null;
  recorder: MediaRecorder | null;
  timer: number | null;
  chunks: Blob[];
}

function releaseRecording(cycle: AudioRecordingCycle) {
  cycle.stream?.getTracks().forEach((track) => track.stop());
  cycle.stream = null;
  if (cycle.timer !== null) window.clearInterval(cycle.timer);
  cycle.timer = null;
  if (cycle.recorder?.state === "recording") cycle.recorder.stop();
}

export function ConversationThread({
  conversation,
  selfId,
  recordingContext,
  holderName,
  degraded,
  agentAvailability,
  manualReplyAvailable,
  busy,
  conflict,
  messages,
  messagesLoading,
  messagesInitialized,
  messagesError,
  hasOlderMessages,
  olderMessagesLoading,
  onLoadOlderMessages,
  onRetryMessages,
  panelOpen,
  isAdmin,
  avatarUrl,
  onAssume,
  onReturn,
  onSend,
  onSendMedia,
  onTogglePanel,
  onDelete,
  onTransfer,
  onBack,
  showBack,
  draft,
  onDraftChange,
  sendingText,
  outsideFilter,
}: {
  conversation: Conversation;
  selfId: string;
  /** Stable authorized session/church identity from the parent; null or absence denies composition. */
  recordingContext: object | null;
  holderName: string | null;
  degraded: boolean;
  agentAvailability: AgentAvailability;
  manualReplyAvailable?: boolean;
  busy: boolean;
  conflict: string | null;
  messages: ChatMessage[];
  messagesLoading: boolean;
  /** A successful snapshot for this selection, including an empty history. */
  messagesInitialized: boolean;
  messagesError?: string | null;
  hasOlderMessages?: boolean;
  olderMessagesLoading?: boolean;
  onLoadOlderMessages?: () => void;
  onRetryMessages?: () => void;
  panelOpen: boolean;
  isAdmin: boolean;
  avatarUrl: string | null;
  onAssume: (c: Conversation) => void;
  onReturn: (c: Conversation) => void;
  onSend: (c: Conversation, text: string) => Promise<boolean>;
  onSendMedia: (c: Conversation, file: File, caption?: string) => Promise<boolean>;
  onTogglePanel: () => void;
  onDelete: (c: Conversation) => void;
  onTransfer: (c: Conversation) => void;
  /** Mobile (master-detail): volta da thread para a lista. */
  onBack?: () => void;
  showBack?: boolean;
  draft: string;
  onDraftChange: (value: string) => void;
  sendingText: boolean;
  outsideFilter?: boolean;
}) {
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [sending, setSending] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recSecs, setRecSecs] = useState(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [announcement, updateAnnouncement] = useState({ text: "", sequence: 0 });
  const setAnnouncement = useCallback((text: string) => {
    updateAnnouncement((previous) => ({ text, sequence: previous.sequence + 1 }));
  }, []);
  const latestMessages = useRef<{ id: string | null; time: string | null } | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const recordingGenerationRef = useRef(0);
  const recordingCycleRef = useRef<AudioRecordingCycle | null>(null);
  const recordingScopeRef = useRef({
    conversationId: conversation.id, context: recordingContext, canCompose: false,
  });

  const invalidateRecording = useCallback(() => {
    recordingGenerationRef.current += 1;
    const cycle = recordingCycleRef.current;
    recordingCycleRef.current = null;
    if (cycle) releaseRecording(cycle);
  }, []);
  const submittingTextRef = useRef(false);
  const submittingMediaRef = useRef(false);
  const followLatestRef = useRef(true);
  const olderScroll = useRef<{ height: number; top: number } | null>(null);

  const estado = effectiveEstado(conversation);
  const paused = iaPausadaSemInteresse(conversation);
  const pill = conversationPill(conversation, agentAvailability);
  const copy = threadCopy(estado, paused, agentAvailability);
  const marker = tipoMarker(conversation);
  const automaticAgentUnavailable =
    conversation.semInteresse || agentAvailability !== "active";

  const holder = conversation.assumidoPor;
  const isMine = estado === "humano" && holder === selfId;
  const heldByOther = estado === "humano" && holder !== null && holder !== selfId;
  const canCompose = isMine && manualReplyAvailable !== false && !degraded && !sendingText && recordingContext != null;

  // Invalidate before painting another conversation or authorization context.
  useLayoutEffect(() => {
    recordingScopeRef.current = {
      conversationId: conversation.id, context: recordingContext, canCompose,
    };
    setPendingFile(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
    setRecording(false);
    setRecSecs(0);
    return invalidateRecording;
  }, [conversation.id, selfId, recordingContext, canCompose, invalidateRecording]);
  useLayoutEffect(() => {
    olderScroll.current = null;
    followLatestRef.current = true;
  }, [conversation.id]);
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (el && olderScroll.current && !olderMessagesLoading) {
      const saved = olderScroll.current;
      el.scrollTop = saved.top + el.scrollHeight - saved.height;
      olderScroll.current = null;
    } else if (el && followLatestRef.current && !olderScroll.current) el.scrollTop = el.scrollHeight;
  }, [conversation.id, messages.length, olderMessagesLoading]);

  useEffect(() => {
    headingRef.current?.focus();
    latestMessages.current = null;
    setAnnouncement("");
  }, [conversation.id, setAnnouncement]);

  useEffect(() => {
    if (!messagesInitialized || messagesLoading || messagesError) {
      latestMessages.current = null;
      setAnnouncement("");
      return;
    }
    const previous = latestMessages.current;
    const last = messages[messages.length - 1];
    if (!last) {
      latestMessages.current = { id: null, time: null };
      return;
    }
    // Initial history and older pages stay silent. Polls announce only newer inbound IDs.
    if (previous) {
      const previousIndex = messages.findIndex((message) => message.id === previous.id);
      const added = messages.filter((message, index) => message.direcao === "in" &&
        (previous.id === null || (previousIndex >= 0 ? index > previousIndex :
          Boolean(previous.time && message.criadoEm && message.criadoEm > previous.time))));
      if (added.length) setAnnouncement(`${added.length} ${added.length === 1 ? "nova mensagem recebida" : "novas mensagens recebidas"}.`);
    }
    latestMessages.current = { id: last.id, time: last.criadoEm };
  }, [messages, messagesLoading, messagesInitialized, messagesError, setAnnouncement]);

  function clearAttachment() {
    setPendingFile(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  // ---- gravação de áudio (Etapa 3) --------------------------------------
  function isCurrentRecording(cycle: AudioRecordingCycle) {
    const scope = recordingScopeRef.current;
    return recordingCycleRef.current === cycle &&
      recordingGenerationRef.current === cycle.generation &&
      scope.conversationId === cycle.conversationId &&
      scope.context === cycle.context && scope.canCompose;
  }


  async function startRecording() {
    if (!canCompose || sending || recording || pendingFile || recordingCycleRef.current) return;
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) return;
    const cycle: AudioRecordingCycle = {
      generation: ++recordingGenerationRef.current,
      conversationId: conversation.id, context: recordingContext,
      stream: null, recorder: null, timer: null, chunks: [],
    };
    recordingCycleRef.current = cycle;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!isCurrentRecording(cycle)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      cycle.stream = stream;
      const mime = pickAudioMime();
      const rec = mime
        ? new MediaRecorder(stream, { mimeType: mime })
        : new MediaRecorder(stream);
      cycle.recorder = rec;
      rec.ondataavailable = (e) => {
        if (isCurrentRecording(cycle) && e.data.size > 0) cycle.chunks.push(e.data);
      };
      rec.onstop = () => {
        if (!isCurrentRecording(cycle)) {
          releaseRecording(cycle);
          return;
        }
        recordingCycleRef.current = null;
        releaseRecording(cycle);
        setRecording(false);
        setRecSecs(0);
        const type = rec.mimeType || mime || "audio/webm";
        const blob = new Blob(cycle.chunks, { type });
        if (blob.size === 0) return;
        setPendingFile(new File([blob], `mensagem-de-voz.${audioExt(type)}`, { type }));
      };
      rec.start();
      setRecording(true);
      setRecSecs(0);
      cycle.timer = window.setInterval(() => {
        if (isCurrentRecording(cycle)) setRecSecs((s) => s + 1);
      }, 1000);
    } catch {
      if (isCurrentRecording(cycle)) {
        invalidateRecording();
        setRecording(false);
        setRecSecs(0);
      } else {
        releaseRecording(cycle);
      }
    }
  }

  function finishRecording() {
    const cycle = recordingCycleRef.current;
    if (cycle && isCurrentRecording(cycle) && cycle.recorder?.state === "recording") {
      cycle.recorder.stop();
    }
  }

  function cancelRecording() {
    invalidateRecording();
    setRecording(false);
    setRecSecs(0);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!canCompose || sending) return;

    // Anexo pendente: envia a mídia (com a legenda atual, se houver).
    if (pendingFile) {
      if (submittingMediaRef.current) return;
      submittingMediaRef.current = true;
      const submissionGeneration = recordingGenerationRef.current;
      setAnnouncement("Enviando mensagem…");
      setSending(true);
      try {
        const ok = await onSendMedia(conversation, pendingFile, draft.trim() || undefined);
        setAnnouncement(ok ? "Mensagem enviada." : "Não foi possível enviar a mensagem. Tente novamente.");
        if (ok && recordingGenerationRef.current === submissionGeneration) {
          clearAttachment();
        }
      } finally {
        submittingMediaRef.current = false;
        setSending(false);
      }
      return;
    }

    const value = draft.trim();
    if (!value) return;
    if (submittingTextRef.current) return;
    submittingTextRef.current = true;
    setAnnouncement("Enviando mensagem…");
    try {
      const ok = await onSend(conversation, value);
      setAnnouncement(ok ? "Mensagem enviada." : "Não foi possível enviar a mensagem. Tente novamente.");
      if (ok) {
        followLatestRef.current = true;
        const el = bodyRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      }
    } finally {
      submittingTextRef.current = false;
    }
  }

  return (
    <div className="conv-thread">
      <div className="thread-head">
        <p className="sr-only" role="status" aria-live="polite" aria-atomic="true"><span key={announcement.sequence}>{announcement.text}</span></p>
        {showBack && onBack ? (
          <button
            type="button"
            className="btn btn-icon thread-back"
            onClick={onBack}
            aria-label="Voltar para a lista de conversas"
            title="Voltar"
          >
            <Icon name="chevron-left" />
          </button>
        ) : null}
        <span className="av" aria-hidden="true">
          {avatarUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={avatarUrl} alt="" className="av-img" />
          ) : (
            contactAvatar(conversation)
          )}
        </span>
        <div className="who">
          <h2 ref={headingRef} tabIndex={-1} className="ib-conversation-heading">{displayName(conversation)}</h2>
          {marker ? (
            <span className={`who-tipo${marker.csim ? " csim" : ""}`}>{marker.label}</span>
          ) : null}
          <span className="mono">
            {conversation.nome
              ? maskPhone(conversation.telefone)
              : "Contato do WhatsApp oficial"}
          </span>
          <span className="ib-thread-state">
            <StatusPill tone={pill.tone}>{pill.label}</StatusPill>
            {estado === "humano" ? (
              <span>{isMine ? "Responsável: você" : `Responsável: ${holderName ?? "não informado"}`}</span>
            ) : null}
          </span>
        </div>
        <div className="ctrl">
          {isMine ? (
            // Nunca promete devolver para uma IA indisponível por contato,
            // igreja ou falha na leitura do estado global.
            <DsButton
              variant="secondary"
              onClick={() => onReturn(conversation)}
              disabled={busy}
              aria-label={
                automaticAgentUnavailable ? "Encerrar atendimento" : "Devolver para a IA"
              }
              title={
                conversation.semInteresse
                  ? "Encerrar o atendimento (a IA segue pausada para este contato)"
                  : agentAvailability === "paused_by_church"
                    ? "Encerrar o atendimento (o agente está pausado pela igreja)"
                    : agentAvailability === "unknown"
                      ? "Encerrar o atendimento (o estado do agente não foi confirmado)"
                      : "Devolver para a IA"
              }
            >
              <Icon name={automaticAgentUnavailable ? "user" : "sparkles"} />
              <span>
                {automaticAgentUnavailable ? "Encerrar atendimento" : "Devolver para a IA"}
              </span>
            </DsButton>
          ) : (
            // Assumir só promete "pausar IA" quando o estado global foi lido e
            // confirma que o agente está ativo.
            <DsButton
              onClick={() => onAssume(conversation)}
              disabled={busy || heldByOther}
              aria-label={
                "Assumir atendimento"
              }
              title={
                heldByOther
                  ? "Conversa já assumida por outro líder"
                  : conversation.semInteresse
                    ? "Assumir o atendimento"
                    : agentAvailability === "paused_by_church"
                      ? "Assumir o atendimento (o agente já está pausado pela igreja)"
                      : agentAvailability === "unknown"
                        ? "Assumir o atendimento (estado global do agente indisponível)"
                        : "Assumir o atendimento e pausar a IA"
              }
            >
              <Icon name="user" />
              <span>
                Assumir atendimento
              </span>
            </DsButton>
          )}
          {isMine || isAdmin ? (
            <DsButton
              variant="tertiary"
              aria-label="Transferir conversa"
              onClick={() => onTransfer(conversation)}
            >
              <Icon name="transfer" />
              <span>Transferir</span>
            </DsButton>
          ) : null}
          <DsButton
            variant="secondary"
            aria-label="Ver pessoa"
            onClick={onTogglePanel}
            aria-pressed={panelOpen}
            className={panelOpen ? "ib-person-active" : undefined}
          >
            <Icon name="info" />
            <span>Ver pessoa</span>
          </DsButton>
          {isAdmin ? (
            <details className="action-disclosure ib-more-actions">
              <summary>Mais ações</summary>
              <div className="action-disclosure-body">
                <DsButton
                  variant="danger"
                  aria-label="Excluir conversa"
                  onClick={() => onDelete(conversation)}
                  className="ib-tool-danger"
                >
                  <Icon name="trash" />
                  <span>Excluir conversa</span>
                </DsButton>
              </div>
            </details>
          ) : null}
        </div>
      </div>

      {/* Banners informam sem dominar a conversa (Gate 8): compactos, borda
          1px completa, texto no tom do estado. Mesmos textos e condições. */}
      <div className="ib-banners">
        {messagesError ? (
          <DsBanner kind="error" action={
            <DsButton variant="secondary" onClick={onRetryMessages} disabled={messagesLoading}>
              Tentar novamente
            </DsButton>
          }>{messagesError}</DsBanner>
        ) : null}
        {outsideFilter ? <DsBanner kind="info">Conversa aberta fora deste filtro.</DsBanner> : null}
        <DsBanner kind="info">{isMine ? "Em atendimento por você. A IA está pausada nesta conversa." : copy.bannerText}</DsBanner>
        {isMine && !degraded && manualReplyAvailable !== true ? (
          <DsBanner kind="warning">
            O envio pelo painel está fechado. A resposta sai pelo celular da igreja.
          </DsBanner>
        ) : null}
        {heldByOther ? (
          <DsBanner kind="warning">
            {conflict ??
              `Em atendimento por ${holderName ?? "outro líder"}. Você não pode assumir agora.`}
          </DsBanner>
        ) : null}
        {conversation.envioBloqueado === true ? (
          <DsBanner kind="warning">
            Envio manual bloqueado: contato sem consentimento confirmado ou com pedido para não receber mensagens (opt-out). Confira o cadastro em Ver pessoa antes de enviar.
          </DsBanner>
        ) : null}
        {degraded ? (
          <DsBanner kind="degraded">
            WhatsApp indisponível (offline ou reconectando). O envio de respostas está
            desabilitado até a conexão ser restabelecida.
          </DsBanner>
        ) : null}
      </div>

      <div className="thread-body" role="region" aria-label="Histórico da conversa" tabIndex={0} ref={bodyRef} onScroll={(event) => {
        const el = event.currentTarget;
        followLatestRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
      }}>
        {hasOlderMessages ? <button type="button" className="btn btn-sm" disabled={olderMessagesLoading} onClick={() => {
          const el = bodyRef.current;
          if (el) olderScroll.current = { height: el.scrollHeight, top: el.scrollTop };
          followLatestRef.current = false;
          onLoadOlderMessages?.();
        }}>{olderMessagesLoading ? "Carregando histórico…" : "Carregar mensagens anteriores"}</button> : null}
        {messagesLoading && messages.length === 0 ? (
          <p
            className="sub"
            style={{ textAlign: "center", color: "var(--faint)", marginTop: "var(--s4)" }}
          >
            Carregando conversa…
          </p>
        ) : messages.length === 0 && !messagesError ? (
          <div className="empty-pane" style={{ padding: "var(--s5)" }}>
            <Icon name="chat" />
            <p className="sub">Ainda não há mensagens nesta conversa.</p>
          </div>
        ) : (
          messages.map((m) => (
            <div
              className={`msg ${m.direcao === "out" ? "out" : "in"}${
                m.tipo !== "texto" ? " msg-media" : ""
              }`}
              key={m.id}
            >
              {isInternalNote(m) ? (
                <span className="msg-author">Anotação interna — não enviada</span>
              ) : m.direcao === "out" && m.autor === "humano" && m.autorNome ? (
                <span className="msg-author">{m.autorNome}</span>
              ) : null}
              <MessageBody m={m} />
              <time dateTime={m.criadoEm ?? undefined} title={messageStamp(m.criadoEm)}>
                {messageTime(m.criadoEm)}
              </time>
            </div>
          ))
        )}
      </div>

      {pendingFile ? (
        <div className="attach-chip">
          <Icon name={attachIcon(pendingFile.type)} />
          <span className="attach-name">{pendingFile.name}</span>
          <button
            type="button"
            className="attach-x"
            onClick={clearAttachment}
            aria-label="Remover anexo"
            disabled={sending}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      ) : null}

      <form className="thread-foot" onSubmit={submit}>
        <input
          ref={fileInputRef}
          type="file"
          aria-label="Arquivo para enviar"
          accept="image/*,application/pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip,audio/*"
          style={{ display: "none" }}
          onChange={(e) => {
            const f = e.target.files?.[0] ?? null;
            if (f) setPendingFile(f);
          }}
          disabled={!canCompose || sending}
        />
        {recording ? (
          <div className="rec-bar">
            <span className="rec-dot" aria-hidden="true" />
            <span className="rec-time">{fmtSecs(recSecs)}</span>
            <span className="rec-label">Gravando áudio…</span>
            <DsButton variant="tertiary" onClick={cancelRecording}>
              Cancelar
            </DsButton>
            <DsButton onClick={finishRecording}>
              <Icon name="check" />
              <span>Pronto</span>
            </DsButton>
          </div>
        ) : (
          <>
            <DsIconButton
              label="Anexar imagem ou arquivo"
              onClick={() => fileInputRef.current?.click()}
              disabled={!canCompose || sending}
            >
              <Icon name="paperclip" />
            </DsIconButton>
            <DsIconButton
              label="Gravar áudio"
              onClick={() => void startRecording()}
              disabled={!canCompose || sending || !!pendingFile}
            >
              <Icon name="mic" />
            </DsIconButton>
            <input
              type="text"
              value={draft}
              onChange={(e) => onDraftChange(e.target.value)}
              aria-label="Resposta ao contato"
              placeholder={
                degraded
                  ? "Envio desabilitado — WhatsApp indisponível"
                  : !isMine
                    ? "Assuma primeiro"
                    : manualReplyAvailable === false
                      ? "Envio pelo painel desativado"
                      : pendingFile
                      ? "Adicione uma legenda (opcional)…"
                      : "Escreva uma resposta…"
              }
              disabled={!canCompose || sending}
            />
            <DsButton
              type="submit"
              aria-label="Enviar mensagem"
              title="Enviar mensagem"
              disabled={
                !canCompose || sending || (!pendingFile && draft.trim().length === 0)
              }
            >
              <Icon name="send" />
              <span>{sending || sendingText ? "Enviando…" : "Enviar"}</span>
            </DsButton>
          </>
        )}
      </form>
    </div>
  );
}
