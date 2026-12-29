"use client";

/**
 * Tela #contatos (legada, deep-link fora do menu — delta-012).
 *
 * Lista (data-table) + detalhe (painel lateral) das pessoas da igreja
 * (api-contacts). Filtra por tipo/acompanhamento via tabs, cria contato
 * (api-create-contact, com dedupe por telefone) e vincula célula (api-link-cell,
 * bloqueando célula inativa/sem líder). empty-state quando vazio; falha ao
 * salvar mantém o formulário preenchido com erro inline.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { StatusPill } from "@/components/dashboard/StatusPill";
import { Dialog } from "@/components/ds/Dialog";
import { DataTable, type Column } from "@/components/ui/DataTable";
import { SessionExpiredError } from "@/lib/api";
import { VisitCellSuggestions } from "./VisitCellSuggestions";
import { useAuth } from "@/lib/auth-context";
import {
  archiveContact,
  ArchiveBlockedError,
  createContact,
  fetchContactDetail,
  fetchContactsPage,
  fetchOffboardingPreflight,
  followStatus,
  linkContactCell,
  tipoLabel,
  tipoTone,
  unarchiveContact,
  updateContact,
  type ArchiveContactResult,
  type Contact,
  type ContactView,
  type CreateContactInput,
  type OffboardingPreflight,
  type UpdateContactInput,
} from "@/lib/contacts-api";
import { ApiError, fetchCells, type Cell } from "@/lib/dashboard-api";
import { isHidden } from "@/lib/hidden-features";
import { Icon } from "@/lib/icons";

import { ArchiveContactModal } from "./ArchiveContactModal";
import { AvaliacaoPanel } from "../enviar/AvaliacaoPanel";
import { EditContactModal } from "./EditContactModal";
import { LinkCellModal } from "./LinkCellModal";
import { FirstCellLinkConflict } from "./FirstCellLinkConflict";
import { firstCellLinkErrorMessage, firstCellLinkReviewReason, useFirstCellLink } from "./useFirstCellLink";
import { NewContactModal } from "./NewContactModal";
import { ReencontroPanel } from "./ReencontroPanel";

import "./people-ux-v2.css";

type Filter = Exclude<ContactView, "membro">;

interface Toast {
  kind: "ok" | "err";
  text: string;
}

// "Líderes de célula" é DERIVADO do vínculo real (liderDeCelula), não do tipo;
// "Aptos sem célula" = fez o Reencontro e ainda não lidera (regra 2026-07-06).
const FILTERS: Array<{ id: Filter; label: string; warn?: boolean }> = [
  { id: "all", label: "Todos" },
  { id: "pending", label: "Sem acompanhamento", warn: true },
  { id: "contato", label: "Contatos" },
  { id: "visitante", label: "Visitantes" },
  { id: "discipulo", label: "Discípulos" },
  { id: "lideres_celula", label: "Líderes de célula" },
  { id: "aptos", label: "Aptos sem célula" },
  { id: "pastor", label: "Pastores" },
  { id: "csim", label: "Fora da igreja", warn: true },
  // FECH-06/REATIVAR-1: pessoas arquivadas ficam FORA das listas normais e
  // só aparecem aqui, com ação "Reativar" (admin/pastor).
  { id: "arquivadas", label: "Arquivadas" },
];

// Mantém o DOM e o custo de reconciliação limitados mesmo em igrejas grandes.
const CONTACTS_PAGE_SIZE = 50;

const ETAPA_LABEL: Record<string, string> = {
  ganhar: "Ganhar",
  consolidar: "Consolidar",
  discipular: "Discipular",
  enviar: "Enviar",
};

function etapaTone(etapa: string | null): "ok" | "warn" | "accent" | "muted" {
  switch (etapa) {
    case "ganhar":
      return "accent";
    case "consolidar":
      return "warn";
    case "discipular":
      return "ok";
    default:
      return "muted";
  }
}

function initials(nome: string): string {
  const parts = nome.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = parts[0]?.[0] ?? "";
  const last = parts.length > 1 ? parts[parts.length - 1]?.[0] ?? "" : "";
  return (first + last).toUpperCase();
}

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 6) return phone;
  const tail = digits.slice(-4);
  const head = digits.slice(0, digits.length - 6);
  return `+${head} •••• ${tail}`;
}

export function ContatosScreen({ selectedId }: { selectedId?: string | null }) {
  const { token, user, expireSession } = useAuth();
  const firstCellLink = useFirstCellLink(token, user?.appUserId, user?.churchId);
  const roles = user?.roles ?? [];
  const canEdit = roles.includes("admin");
  // FECH-06/REATIVAR-1: o backend aceita admin/pastor no unarchive.
  const canReactivate = canEdit || roles.includes("pastor");

  const [contacts, setContacts] = useState<Contact[]>([]);
  const [cells, setCells] = useState<Cell[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [currentPage, setCurrentPage] = useState(1);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const trimmed = search.trim().slice(0, 120);
    if (trimmed === query) return;
    const timer = window.setTimeout(() => {
      setQuery(trimmed);
      setCurrentPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [search, query]);
  const currentDataKey = `${filter}:${currentPage}:${query}`;
  const hasCurrentData = loadedKey === currentDataKey;
  const [pagination, setPagination] = useState({
    page: 1,
    pageSize: CONTACTS_PAGE_SIZE,
    total: 0,
  });
  const screenRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const listHeadingRef = useRef<HTMLHeadingElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const listScrollRef = useRef(0);
  const focusedSelectionRef = useRef<string | null>(null);
  const [selected, setSelected] = useState<string | null>(selectedId ?? null);
  // Um deep-link pode apontar para alguém que não está nas 50 linhas atuais.
  // Esse registro alimenta somente o painel lateral; nunca entra na tabela.
  const [detachedSelected, setDetachedSelected] = useState<Contact | null>(null);
  const [selectedDetailLoading, setSelectedDetailLoading] = useState(false);
  const [selectedDetailError, setSelectedDetailError] = useState<string | null>(null);

  const [showNew, setShowNew] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [linkTarget, setLinkTarget] = useState<Contact | null>(null);
  const linkReview = linkTarget ? firstCellLink.reviewFor(linkTarget.id) : undefined;
  const [linkError, setLinkError] = useState<string | null>(null);
  useLayoutEffect(() => {
    setLinkTarget(null);
    setLinkError(null);
  }, [firstCellLink, selectedId]);
  const [editTarget, setEditTarget] = useState<Contact | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [editSaving, setEditSaving] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);

  // Arquivamento de Pessoa (M7B-W3.2B, admin-only) — nunca hard delete.
  const [archiveTarget, setArchiveTarget] = useState<Contact | null>(null);
  const [archivePreflight, setArchivePreflight] = useState<OffboardingPreflight | null>(null);
  const [archivePreflightLoading, setArchivePreflightLoading] = useState(false);
  const [archivePreflightError, setArchivePreflightError] = useState<string | null>(null);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  // O estado arquivado PERSISTE após reload: GET /contacts expõe o booleano
  // `arquivada` (FECH-06) e é ele quem manda no selo/ações do detalhe. Este
  // registro de sessão guarda apenas os METADADOS do arquivamento que a
  // própria sessão acabou de fazer (arquivada_em/por/motivo do resultado do
  // POST), que o GET de lista não traz.
  const [archivedInfo, setArchivedInfo] = useState<Record<string, ArchiveContactResult>>({});

  // Reativação (desarquivamento) de Pessoa — FECH-06/REATIVAR-1.
  const [unarchiveTarget, setUnarchiveTarget] = useState<Contact | null>(null);
  const unarchiveInFlight = useRef(false);
  const [unarchiveBusy, setUnarchiveBusy] = useState(false);
  const [unarchiveError, setUnarchiveError] = useState<string | null>(null);

  // A avaliação ao lado mostra a marca do Reencontro: relê quando ela muda.
  const [avaliacaoReload, setAvaliacaoReload] = useState(0);

  const handleSessionError = useCallback(
    (err: unknown): boolean => {
      if (err instanceof SessionExpiredError) {
        expireSession();
        return true;
      }
      return false;
    },
    [expireSession],
  );

  // Uma troca rápida de página pode inverter a ordem das respostas. Só a
  // requisição mais recente pode atualizar a tabela.
  const loadRequestRef = useRef(0);
  const loadControllerRef = useRef<AbortController | null>(null);
  // Células mudam muito menos que a página/filtro de contatos. Reaproveite a
  // mesma promessa por sessão para que paginar não repita esse request.
  const cellsRequestRef = useRef<{
    token: string;
    request: ReturnType<typeof fetchCells>;
  } | null>(null);
  const fetchCellsOnce = useCallback(() => {
    if (!token) throw new Error("Sessão indisponível");
    const cached = cellsRequestRef.current;
    if (cached?.token === token) return cached.request;

    const entry = { token, request: fetchCells(token) };
    cellsRequestRef.current = entry;
    void entry.request.catch(() => {
      // Uma falha pode ser tentada novamente na próxima carga.
      if (cellsRequestRef.current === entry) cellsRequestRef.current = null;
    });
    return entry.request;
  }, [token]);
  const loadPage = useCallback(
    async (requestedPage: number) => {
      if (!token) return;
      loadControllerRef.current?.abort();
      const controller = new AbortController();
      loadControllerRef.current = controller;
      const requestId = ++loadRequestRef.current;
      const dataKey = `${filter}:${requestedPage}:${query}`;
      setLoading(true);
      setError(null);
      try {
        const page = await fetchContactsPage(token, {
            page: requestedPage,
            pageSize: CONTACTS_PAGE_SIZE,
            view: filter,
            signal: controller.signal,
            ...(query ? {q: query} : {}),
          });
        if (controller.signal.aborted || loadRequestRef.current !== requestId) return;
        // Names support arrives independently; a cells outage does not hide people.
        void fetchCellsOnce().then(cellPage => { if (loadRequestRef.current === requestId) setCells(cellPage.items); }).catch(handleSessionError);
        if (loadRequestRef.current !== requestId) return;
        // Defesa adicional contra um backend/mocked response fora do contrato:
        // nunca renderize mais linhas do que o orçamento desta tela.
        setContacts(page.items.slice(0, CONTACTS_PAGE_SIZE));
        setPagination({
          page: page.page,
          pageSize: Math.min(page.pageSize, CONTACTS_PAGE_SIZE),
          total: page.total,
        });
        setLoadedKey(dataKey);
      } catch (err) {
        if (controller.signal.aborted || loadRequestRef.current !== requestId) return;
        if (handleSessionError(err)) return;
        // Preserve a última página confirmada. hasCurrentData impede que ela
        // apareça sob outro filtro/página enquanto a nova leitura falhou.
        setError(
          err instanceof ApiError ? err.message : "Não foi possível carregar os contatos.",
        );
      } finally {
        if (loadControllerRef.current === controller) loadControllerRef.current = null;
        if (loadRequestRef.current === requestId) setLoading(false);
      }
    },
    [token, filter, query, handleSessionError, fetchCellsOnce],
  );

  useEffect(() => {
    void loadPage(currentPage);
    return () => {
      loadRequestRef.current += 1;
      loadControllerRef.current?.abort();
      loadControllerRef.current = null;
    };
  }, [currentPage, loadPage]);

  // Deep-link: sincroniza seleção quando o id do hash muda.
  useEffect(() => {
    if (selectedId) setSelected(selectedId);
  }, [selectedId]);

  const toastTimer = useRef<number | null>(null);
  const flashToast = useCallback((t: Toast) => {
    setToast(t);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3200);
  }, []);
  useEffect(
    () => () => {
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
    },
    [],
  );

  const selectedPageContact = useMemo(
    () => contacts.find((c) => c.id === selected) ?? null,
    [contacts, selected],
  );
  const selectedContact =
    selectedPageContact ?? (detachedSelected?.id === selected ? detachedSelected : null);
  const hasDetachedSelection = detachedSelected?.id === selected;

  // A conferência vale para a ficha e a versão que estavam abertas ao iniciar o GET.
  const reviewSource = useMemo(() => ({ contact: selectedContact, scope: firstCellLink }), [selectedContact, firstCellLink]);
  const activeReviewSource = useRef<typeof reviewSource | null>(null);
  const [reviewedCell, setReviewedCell] = useState<{
    source: typeof reviewSource;
    id: string | null;
    name: string | null;
  } | null>(null);
  useLayoutEffect(() => {
    activeReviewSource.current = reviewSource;
    setReviewedCell(null);
    return () => { activeReviewSource.current = null; };
  }, [reviewSource]);

  const checkedCell = reviewedCell?.source === reviewSource ? reviewedCell : null;
  const detailCellId = checkedCell ? checkedCell.id : selectedContact?.celulaId ?? null;
  const needsCellReview = !detailCellId && !!selectedContact && !!firstCellLink.reviewFor(selectedContact.id);


  const openPerson = useCallback((contact: Contact) => {
    openerRef.current = document.activeElement as HTMLElement | null;
    listScrollRef.current = screenRef.current?.scrollTop ?? 0;
    setSelected(contact.id);
  }, []);

  const returnToList = useCallback(() => {
    setSelected(null);
    focusedSelectionRef.current = null;
    window.requestAnimationFrame(() => {
      const opener = openerRef.current;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
      else listHeadingRef.current?.focus({ preventScroll: true });
      if (screenRef.current) screenRef.current.scrollTop = listScrollRef.current;
    });
  }, []);

  useEffect(() => {
    if (!selected) {
      focusedSelectionRef.current = null;
      return;
    }
    if (!selectedContact || focusedSelectionRef.current === selected) return;
    focusedSelectionRef.current = selected;
    detailRef.current?.focus({ preventScroll: true });
    if (window.matchMedia?.("(max-width: 860px)").matches && screenRef.current) {
      screenRef.current.scrollTop = 0;
    }
  }, [selected, selectedContact]);

  // Busca pontual para deep-link fora da página. A geração impede que uma
  // resposta atrasada do contato A substitua o contato B selecionado depois.
  const selectedDetailRequestRef = useRef(0);
  useEffect(() => {
    const requestId = ++selectedDetailRequestRef.current;

    if (!token || !hasCurrentData || !selected) {
      setDetachedSelected(null);
      setSelectedDetailLoading(false);
      setSelectedDetailError(null);
      return;
    }
    if (selectedPageContact) {
      setDetachedSelected(null);
      setSelectedDetailLoading(false);
      setSelectedDetailError(null);
      return;
    }
    if (hasDetachedSelection) {
      setSelectedDetailLoading(false);
      setSelectedDetailError(null);
      return;
    }

    setDetachedSelected(null);
    setSelectedDetailLoading(true);
    setSelectedDetailError(null);
    void fetchContactDetail(token, selected)
      .then((detail) => {
        if (selectedDetailRequestRef.current !== requestId) return;
        setDetachedSelected(detail);
      })
      .catch((err: unknown) => {
        if (selectedDetailRequestRef.current !== requestId) return;
        if (handleSessionError(err)) return;
        setSelectedDetailError(
          err instanceof ApiError ? err.message : "Não foi possível carregar este contato.",
        );
      })
      .finally(() => {
        if (selectedDetailRequestRef.current === requestId) {
          setSelectedDetailLoading(false);
        }
      });
  }, [
    token,
    hasCurrentData,
    selected,
    selectedPageContact,
    hasDetachedSelection,
    handleSessionError,
  ]);

  const cellName = useCallback(
    (id: string | null) => (id ? cells.find((c) => c.id === id)?.nome ?? "—" : "—"),
    [cells],
  );

  const handleCreate = useCallback(
    async (input: CreateContactInput) => {
      if (!token) return;
      setSaving(true);
      setFormError(null);
      try {
        const result = await createContact(token, input);
        // Novo contato pode não pertencer ao filtro atual. Volte à visão
        // canônica e revalide no servidor, preservando o detalhe no intervalo.
        setDetachedSelected(result.contact);
        setSelected(result.contact.id);
        const alreadyOnFirstAllPage = filter === "all" && currentPage === 1;
        setFilter("all");
        setCurrentPage(1);
        if (alreadyOnFirstAllPage) await loadPage(1);
        setShowNew(false);
        flashToast({
          kind: "ok",
          text: result.deduped
            ? "Já existe um contato com esse telefone — abrindo o existente."
            : `Contato ${result.contact.nome} criado.`,
        });
      } catch (err) {
        if (handleSessionError(err)) return;
        // Mantém o formulário preenchido; erro inline no modal.
        setFormError(
          err instanceof ApiError ? err.message : "Não foi possível salvar o contato.",
        );
      } finally {
        setSaving(false);
      }
    },
    [token, filter, currentPage, loadPage, flashToast, handleSessionError],
  );

  const handleLink = useCallback(
    async (celulaId: string) => {
      if (!token || !linkTarget || !firstCellLink.begin(linkTarget.id)) return;
      setLinkError(null);
      try {
        const updated = await linkContactCell(token, linkTarget.id, celulaId);
        if (!firstCellLink.isCurrent()) return;
        setContacts((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
        setDetachedSelected((prev) =>
          prev?.id === updated.id ? { ...prev, ...updated } : prev,
        );
        if (selected === updated.id) setDetachedSelected(updated);
        await loadPage(currentPage);
        if (!firstCellLink.isCurrent()) return;
        flashToast({ kind: "ok", text: `${updated.nome} conectado à célula.` });
        setLinkTarget(current => current === linkTarget ? null : current);
      } catch (err) {
        if (!firstCellLink.isCurrent() || handleSessionError(err)) return;
        const reason = firstCellLinkReviewReason(err);
        if (reason) firstCellLink.block(linkTarget.id, reason);
        else setLinkError(firstCellLinkErrorMessage(err));
      } finally {
        firstCellLink.end(linkTarget.id);
      }
    },
    [token, linkTarget, selected, currentPage, loadPage, flashToast, handleSessionError, firstCellLink],
  );

  const handleUpdate = useCallback(
    async (input: UpdateContactInput) => {
      if (!token || !editTarget) return;
      setEditSaving(true);
      setEditError(null);
      try {
        const updated = await updateContact(token, editTarget.id, input);
        setContacts((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
        setDetachedSelected((prev) =>
          prev?.id === updated.id ? { ...prev, ...updated } : prev,
        );
        if (selected === updated.id) setDetachedSelected(updated);
        await loadPage(currentPage);
        flashToast({ kind: "ok", text: `${updated.nome} atualizado.` });
        setEditTarget(null);
      } catch (err) {
        if (handleSessionError(err)) return;
        setEditError(
          err instanceof ApiError ? err.message : "Não foi possível salvar as alterações.",
        );
      } finally {
        setEditSaving(false);
      }
    },
    [token, editTarget, selected, currentPage, loadPage, flashToast, handleSessionError],
  );

  const handleReencontroSaved = useCallback(
    (updated: Contact) => {
      setContacts((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      if (selected === updated.id) setDetachedSelected(updated);
      setAvaliacaoReload((n) => n + 1);
      flashToast({
        kind: "ok",
        text: `Reencontro de ${updated.nome} ${updated.aptoLider ? "marcado" : "desmarcado"}.`,
      });
      void loadPage(currentPage);
    },
    [selected, currentPage, loadPage, flashToast],
  );

  // Geração da requisição de preflight: A pode ser aberto, o usuário trocar
  // para B antes de A responder, e a resposta de A chegar DEPOIS da de B
  // (rede não garante ordem). Sem essa guarda, a resposta tardia de A
  // sobrescreveria o preflight/erro/loading que a tela já mostra para B.
  // Cada chamada real de loadArchivePreflight reserva o próximo número; só a
  // MAIS RECENTE tem permissão de gravar estado — qualquer uma que resolva
  // depois de já ter sido superada por uma chamada mais nova é descartada.
  const archivePreflightRequestRef = useRef(0);

  const loadArchivePreflight = useCallback(
    async (target: Contact) => {
      if (!token) return;
      const requestId = ++archivePreflightRequestRef.current;
      setArchivePreflightLoading(true);
      setArchivePreflightError(null);
      try {
        const result = await fetchOffboardingPreflight(token, target.id);
        if (archivePreflightRequestRef.current !== requestId) return; // resposta obsoleta
        setArchivePreflight(result);
      } catch (err) {
        if (archivePreflightRequestRef.current !== requestId) return; // resposta obsoleta
        if (handleSessionError(err)) return;
        setArchivePreflightError(
          err instanceof ApiError
            ? err.message
            : "Não foi possível verificar se esta pessoa pode ser arquivada.",
        );
      } finally {
        if (archivePreflightRequestRef.current === requestId) {
          setArchivePreflightLoading(false);
        }
      }
    },
    [token, handleSessionError],
  );

  useEffect(() => {
    if (archiveTarget) void loadArchivePreflight(archiveTarget);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [archiveTarget]);

  const handleArchiveConfirm = useCallback(
    async (motivo: string) => {
      if (!token || !archiveTarget) return;
      setArchiveBusy(true);
      setArchiveError(null);
      try {
        const result = await archiveContact(token, archiveTarget.id, motivo);
        const nextTotal = Math.max(0, pagination.total - 1);
        const lastPage = Math.max(1, Math.ceil(nextTotal / pagination.pageSize));
        const targetPage = Math.min(currentPage, lastPage);
        if (selected === result.pessoa_id) {
          setDetachedSelected({ ...archiveTarget, arquivada: true });
        }
        setArchivedInfo((prev) => ({ ...prev, [result.pessoa_id]: result }));
        flashToast({
          kind: "ok",
          text: result.ja_arquivada
            ? `${archiveTarget.nome} já estava arquivada.`
            : `${archiveTarget.nome} foi arquivada.`,
        });
        setArchiveTarget(null);
        setArchivePreflight(null);
        if (targetPage !== currentPage) setCurrentPage(targetPage);
        // Offset pagination shifts the next row into this page after removal.
        // Reload every time so no contact is skipped on the following page.
        await loadPage(targetPage);
      } catch (err) {
        if (handleSessionError(err)) return;
        if (err instanceof ArchiveBlockedError) {
          // Bloqueadores surgiram entre o GET de preflight e a confirmação
          // (TOCTOU): reexibe a lista revalidada pelo backend, sem fechar.
          setArchivePreflight(err.preflight);
          setArchiveError("Novos vínculos impedem o arquivamento agora. Revise a lista abaixo.");
          return;
        }
        setArchiveError(
          err instanceof ApiError ? err.message : "Não foi possível arquivar esta pessoa.",
        );
      } finally {
        setArchiveBusy(false);
      }
    },
    [
      token,
      archiveTarget,
      selected,
      pagination,
      currentPage,
      loadPage,
      flashToast,
      handleSessionError,
    ],
  );

  const handleUnarchiveConfirm = useCallback(async () => {
    if (!token || !unarchiveTarget || unarchiveInFlight.current) return;
    unarchiveInFlight.current = true;
    setUnarchiveBusy(true);
    setUnarchiveError(null);
    try {
      const personId = unarchiveTarget.id;
      const alreadyActive = await unarchiveContact(token, personId).then(
        () => false,
        (err: unknown) => {
          // O servidor usa 409 também para conflitos de telefone.
          if (err instanceof ApiError && err.status === 409 && err.message === "Pessoa não está arquivada") {
            return true;
          }
          throw err;
        },
      );
      const nextTotal = Math.max(0, pagination.total - 1);
      const lastPage = Math.max(1, Math.ceil(nextTotal / pagination.pageSize));
      const targetPage = Math.min(currentPage, lastPage);
      if (selected === personId) {
        setDetachedSelected({ ...unarchiveTarget, arquivada: false });
      }
      // O selo de sessão do fluxo de arquivar (se houver) também deixa de valer.
      setArchivedInfo((prev) => {
        if (!(personId in prev)) return prev;
        const next = { ...prev };
        delete next[personId];
        return next;
      });
      flashToast({
        kind: "ok",
        text: alreadyActive ? `O cadastro de ${unarchiveTarget.nome} já estava ativo.` : `${unarchiveTarget.nome} foi reativada.`,
      });
      setUnarchiveTarget(null);
      if (targetPage !== currentPage) setCurrentPage(targetPage);
      await loadPage(targetPage);
    } catch (err) {
      if (handleSessionError(err)) return;
      setUnarchiveError(
        err instanceof ApiError ? err.message : "Não foi possível reativar esta pessoa.",
      );
    } finally {
      unarchiveInFlight.current = false;
      setUnarchiveBusy(false);
    }
  }, [
    token,
    unarchiveTarget,
    selected,
    pagination,
    currentPage,
    loadPage,
    flashToast,
    handleSessionError,
  ]);

  const columns: Array<Column<Contact>> = useMemo(
    () => [
      {
        header: "Pessoa",
        cell: (c) => (
          <>
            {/* Avatar só aparece no card mobile (oculto na tabela desktop). */}
            <span className="avatar" aria-hidden="true">
              {initials(c.nome)}
            </span>
            <div className="person-id">
              <div className="nm">{c.nome}</div>
              <div className="sub mono">{maskPhone(c.telefone)}</div>
            </div>
          </>
        ),
      },
      {
        header: "Tipo",
        cell: (c) =>
          c.semInteresse ? (
            <StatusPill tone="danger">Fora da igreja</StatusPill>
          ) : (
            <>
              <StatusPill tone={tipoTone(c.tipo)}>{tipoLabel(c.tipo)}</StatusPill>
              {c.liderDeCelula ? (
                <StatusPill tone="ok">Líder de célula</StatusPill>
              ) : c.aptoLider ? (
                <StatusPill tone="accent">Apto</StatusPill>
              ) : null}
            </>
          ),
      },
      {
        header: "Célula",
        cell: (c) => <span className="sub">{cellName(c.celulaId)}</span>,
      },
      {
        header: "Estágio na Visão",
        cell: (c) =>
          c.semInteresse ? (
            // CSIM está fora da Visão G12 — sem chip de etapa.
            <span className="sub">Fora da visão</span>
          ) : c.etapa ? (
            <StatusPill tone={etapaTone(c.etapa)}>
              {ETAPA_LABEL[c.etapa] ?? c.etapa}
            </StatusPill>
          ) : (
            <span className="sub">—</span>
          ),
      },
      {
        header: "Detalhe",
        cell: (c) => (
          <button
            type="button"
            className="btn btn-sm people-open"
            aria-label={`Abrir pessoa: ${c.nome}`}
            aria-pressed={selected === c.id}
            aria-controls="people-detail"
            onKeyDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); openPerson(c); }}
          >
            Abrir pessoa
          </button>
        ),
      },
      // FECH-06/REATIVAR-1: só a aba "Arquivadas" ganha a coluna de ação, e
      // apenas para papéis que o backend aceita no unarchive (admin/pastor).
      ...(filter === "arquivadas" && canReactivate
        ? [
            {
              header: "Ações",
              cell: (c: Contact) => (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={(e) => {
                    // Não abrir o painel de detalhe ao clicar na ação da linha.
                    e.stopPropagation();
                    setUnarchiveError(null);
                    setUnarchiveTarget(c);
                  }}
                >
                  Reativar
                </button>
              ),
            } satisfies Column<Contact>,
          ]
        : []),
    ],
    [cellName, filter, canReactivate, selected, openPerson],
  );

  const showSkeleton = loading && !hasCurrentData;
  const totalPages = Math.max(1, Math.ceil(pagination.total / pagination.pageSize));
  const pageStart = pagination.total === 0 ? 0 : (pagination.page - 1) * pagination.pageSize + 1;
  const pageEnd =
    pagination.total === 0
      ? 0
      : Math.min(pageStart + contacts.length - 1, pagination.total);

  return (
    <div ref={screenRef} className={`screen people-screen people-ux${selected ? " people-ux--detail-open" : ""}`} key="contatos">
      <div className="screen-head">
        <div className="titles">
          <h2 ref={listHeadingRef} tabIndex={-1}>Pessoas</h2>
          <p>Encontre o registro e acompanhe o próximo passo.</p>
        </div>
        <div className="actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              setFormError(null);
              setShowNew(true);
            }}
          >
            <Icon name="ganhar" />
            <span>Cadastrar pessoa</span>
          </button>
        </div>
      </div>

      {error ? (
        <div className="error-banner" role="alert">
          <Icon name="alert" />
          <span>{error}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void loadPage(currentPage)}
            disabled={loading}
          >
            Tentar novamente
          </button>
        </div>
      ) : null}

      <div className="people-toolbar people-list-region">
        <div className="field">
          <label htmlFor="people-filter">Filtrar pessoas</label>
          <select
            id="people-filter"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value as Filter);
              setSelected(null);
              setCurrentPage(1);
            }}
          >
            {FILTERS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="people-search">Buscar nome, telefone ou e-mail</label>
          <input id="people-search" type="search" value={search} maxLength={120} onChange={event => setSearch(event.target.value)} autoComplete="off" />
        </div>
        <p className="people-meta" role="status" aria-live="polite">
          {hasCurrentData && !error
            ? `${pagination.total} ${pagination.total === 1 ? "pessoa" : "pessoas"} neste filtro`
            : loading ? "Carregando pessoas…" : "Lista indisponível"}
        </p>
      </div>

      <div className="dash-grid people-layout">
        <div className="card people-list-region" aria-busy={loading}>
          {showSkeleton ? (
            <div className="queue">
              {Array.from({ length: 5 }).map((_, i) => (
                <div className="qitem skeleton" key={i}>
                  <span className="qicon sk-icon" />
                  <div className="qbody">
                    <div className="sk-line sk-md" />
                    <div className="sk-line sk-sm" />
                  </div>
                </div>
              ))}
            </div>
          ) : !hasCurrentData ? null : (
            <>
              <DataTable
                className="people-cards people-table"
                columns={columns}
                rows={contacts}
                rowKey={(c) => c.id}
                empty={{
                  icon: "user",
                  title:
                    filter === "all" && pagination.total === 0
                      ? "Nenhum contato ainda."
                      : "Nenhum contato neste filtro.",
                  hint:
                    filter === "all" && pagination.total === 0
                      ? "Crie um contato ou aguarde o agente registrar as conversas."
                      : undefined,
                }}
                onRowClick={openPerson}
              />

              {hasCurrentData ? (
                <nav
                  aria-label="Paginação de contatos"
                  aria-busy={loading}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "var(--s2)",
                    flexWrap: "wrap",
                    padding: "var(--s3)",
                    borderTop: "1px solid var(--border)",
                  }}
                >
                  <span className="sub" role="status" aria-live="polite">
                    Mostrando {pageStart}–{pageEnd} de {pagination.total}. Página{" "}
                    {pagination.page} de {totalPages}.
                  </span>
                  <span style={{ display: "flex", gap: "var(--s2)" }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={loading || currentPage <= 1}
                      onClick={() => {
                        setSelected(null);
                        setCurrentPage((page) => Math.max(1, page - 1));
                      }}
                    >
                      Anterior
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={loading || currentPage >= totalPages}
                      onClick={() => {
                        setSelected(null);
                        setCurrentPage((page) => Math.min(totalPages, page + 1));
                      }}
                    >
                      Próxima
                    </button>
                  </span>
                </nav>
              ) : null}
            </>
          )}
        </div>

        <section
          ref={detailRef}
          id="people-detail"
          className="dash-side people-detail-region"
          tabIndex={-1}
          aria-label={selectedContact ? `Detalhes de ${selectedContact.nome}` : "Detalhes da pessoa"}
        >
          {selected ? (
            <button type="button" className="btn people-back" onClick={returnToList}>
              Voltar à lista de pessoas
            </button>
          ) : null}
          {selected && !selectedContact && selectedDetailLoading ? (
            <div className="card card-pad" role="status">
              Carregando detalhes do contato…
            </div>
          ) : selected && !selectedContact && selectedDetailError ? (
            <div className="error-banner" role="alert">
              <Icon name="alert" />
              <span>{selectedDetailError}</span>
            </div>
          ) : (
            <ContactDetail
              contact={selectedContact}
              cellId={detailCellId}
              cellName={checkedCell?.name || cellName(detailCellId)}
              needsCellReview={needsCellReview}
              busy={!!selectedContact && firstCellLink.isPending(selectedContact.id)}
              canEdit={canEdit}
              onVisitConfirmed={() => {
                if (!token || !selectedContact) return;
                return fetchContactDetail(token, selectedContact.id).then(updated => {
                  setContacts(prev => prev.map(c => c.id === updated.id ? updated : c));
                  setDetachedSelected(updated);
                });
              }}
              archived={selectedContact ? archivedInfo[selectedContact.id] : undefined}
              onEdit={() => {
                if (!selectedContact) return;
                setEditError(null);
                setEditTarget(selectedContact);
              }}
              onLink={() => {
                if (!selectedContact) return;
                setLinkError(null);
                setLinkTarget(selectedContact);
              }}
              onArchive={() => {
                if (!selectedContact) return;
                setArchivePreflight(null);
                setArchivePreflightError(null);
                setArchiveError(null);
                setArchiveTarget(selectedContact);
              }}
            />
          )}
          {selectedContact && token && canEdit ? (
            <ReencontroPanel
              key={`reencontro-${selectedContact.id}`}
              contact={selectedContact}
              arquivada={selectedContact.arquivada === true || archivedInfo[selectedContact.id] !== undefined}
              token={token}
              onExpired={expireSession}
              onSaved={handleReencontroSaved}
            />
          ) : null}
          {selectedContact && token && (roles.includes("admin") || roles.includes("pastor")) ? (
            <AvaliacaoPanel key={selectedContact.id} pessoaId={selectedContact.id} token={token} reloadToken={avaliacaoReload} onExpired={expireSession} onSaved={async () => {
              const updated = await fetchContactDetail(token, selectedContact.id);
              setContacts(prev => prev.map(c => c.id === updated.id ? updated : c));
              setDetachedSelected(updated);
            }} />
          ) : null}
        </section>
      </div>

      {showNew ? (
        <NewContactModal
          busy={saving}
          error={formError}
          onClose={() => setShowNew(false)}
          onSubmit={(input) => void handleCreate(input)}
        />
      ) : null}

      {linkTarget ? (
        <LinkCellModal
          key={linkReview ? `${linkTarget.id}-conflict` : linkTarget.id}
          conflict={linkReview ? (
            <FirstCellLinkConflict
              personId={linkTarget.id}
              reason={linkReview}
              onReviewed={detail => {
                if (activeReviewSource.current !== reviewSource || detail.id !== reviewSource.contact?.id) return false;
                setReviewedCell({ source: reviewSource, id: detail.celulaId, name: detail.celulaNome });
                return true;
              }}
            />
          ) : null}
          token={token}
          onSessionExpired={expireSession}
          cells={cells}
          contactName={linkTarget.nome}
          busy={firstCellLink.isPending(linkTarget.id)}
          error={linkError}
          onClose={() => {
            setLinkTarget(null);
            setLinkError(null);
          }}
          onLink={(celulaId) => void handleLink(celulaId)}
        />
      ) : null}

      {editTarget ? (
        <EditContactModal
          contact={editTarget}
          busy={editSaving}
          error={editError}
          onClose={() => {
            setEditTarget(null);
            setEditError(null);
          }}
          onSubmit={(input) => void handleUpdate(input)}
        />
      ) : null}

      {archiveTarget ? (
        <ArchiveContactModal
          contact={archiveTarget}
          preflight={archivePreflight}
          preflightLoading={archivePreflightLoading}
          preflightError={archivePreflightError}
          busy={archiveBusy}
          error={archiveError}
          onRetryPreflight={() => void loadArchivePreflight(archiveTarget)}
          onClose={() => {
            setArchiveTarget(null);
            setArchivePreflight(null);
            setArchivePreflightError(null);
            setArchiveError(null);
          }}
          onConfirm={(motivo) => void handleArchiveConfirm(motivo)}
        />
      ) : null}

      {/* Confirmação de reativação — FECH-06/REATIVAR-1 (ds/Dialog, nunca window.confirm). */}
      <Dialog
        open={unarchiveTarget !== null}
        onClose={() => {
          if (unarchiveBusy) return;
          setUnarchiveTarget(null);
          setUnarchiveError(null);
        }}
        title="Reativar pessoa"
        description={
          unarchiveTarget
            ? `${unarchiveTarget.nome} voltará às listas normais e sairá de "Arquivadas".`
            : undefined
        }
        footer={
          <>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setUnarchiveTarget(null);
                setUnarchiveError(null);
              }}
              disabled={unarchiveBusy}
            >
              Cancelar
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleUnarchiveConfirm()}
              disabled={unarchiveBusy}
            >
              {unarchiveBusy ? "Reativando…" : "Reativar"}
            </button>
          </>
        }
      >
        {unarchiveError ? (
          <div className="error-banner" role="alert">
            <Icon name="alert" />
            <span>{unarchiveError}</span>
          </div>
        ) : null}
      </Dialog>

      {toast ? (
        <div className={`toast ${toast.kind}`} role="status">
          <Icon name={toast.kind === "ok" ? "check" : "alert"} />
          <span>{toast.text}</span>
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Painel de detalhe do contato
// ---------------------------------------------------------------------------
function ContactDetail({
  contact,
  cellId,
  cellName,
  needsCellReview,
  busy,
  canEdit,
  archived,
  onEdit,
  onLink,
  onArchive,
  onVisitConfirmed,
}: {
  contact: Contact | null;
  cellId: string | null;
  cellName: string;
  needsCellReview: boolean;
  busy: boolean;
  canEdit: boolean;
  /** Metadados de um arquivamento feito NESTA sessão (o estado arquivado em
   * si persiste via `contact.arquivada`, que o backend expõe no GET). */
  archived?: ArchiveContactResult;
  onEdit: () => void;
  onLink: () => void;
  onArchive: () => void;
  onVisitConfirmed: () => void | Promise<void>;
}) {
  if (!contact) {
    return (
      <div className="card card-pad">
        <div className="empty-state" style={{ padding: "var(--s5)" }}>
          <Icon name="user" />
          <p>
            <strong>Selecione um contato</strong> para ver os detalhes e conectá-lo a
            uma célula.
          </p>
        </div>
      </div>
    );
  }

  const status = followStatus(contact);
  // Persistente (backend) OU recém-arquivada nesta sessão (metadados locais).
  const isArquivada = contact.arquivada === true || archived !== undefined;

  return (
    <div className="card card-pad">
      <div className="detail-head">
        <div className="people-detail-identity">
          <span className="avatar" aria-hidden="true">{initials(contact.nome)}</span>
          <div>
            <h3>{contact.nome}</h3>
            <div className="sub mono">{contact.telefone}</div>
          </div>
        </div>
        {isArquivada ? (
          <StatusPill tone="muted">Arquivada</StatusPill>
        ) : contact.semInteresse ? (
          <StatusPill tone="danger">Fora da igreja</StatusPill>
        ) : (
          <StatusPill tone={tipoTone(contact.tipo)}>{tipoLabel(contact.tipo)}</StatusPill>
        )}
      </div>

      {isHidden("sugestoesPorVisita") ? null : <VisitCellSuggestions key={contact.id} personId={contact.id} onConfirmed={onVisitConfirmed} />}
      <dl className="detail-list people-context">
        <div><dt>Acompanhamento</dt><dd><StatusPill tone={status.tone}>{status.label}</StatusPill></dd></div>
        <div><dt>Célula</dt><dd>{cellId ? cellName : needsCellReview ? "Vínculo a conferir" : "Nenhuma célula vinculada"}</dd></div>
        {!contact.semInteresse && contact.etapa ? (
          <div><dt>Etapa atual</dt><dd>{ETAPA_LABEL[contact.etapa] ?? contact.etapa}</dd></div>
        ) : null}
      </dl>

      {!isArquivada && !cellId ? (
        <button type="button" className="btn btn-primary btn-block" onClick={onLink} disabled={busy}>
          <Icon name="link" /><span>{needsCellReview ? "Rever vínculo da célula" : "Vincular célula"}</span>
        </button>
      ) : canEdit && !isArquivada ? (
        <button type="button" className="btn btn-primary btn-block" onClick={onEdit} disabled={busy}>
          Editar dados
        </button>
      ) : null}

      <details className="people-disclosure">
        <summary>Contato e percurso</summary>
        <dl className="detail-list">
        {contact.semInteresse ? (
          <div>
            <dt>Motivo (Fora da igreja)</dt>
            <dd>{contact.semInteresseMotivo?.trim() || "—"}</dd>
          </div>
        ) : null}
        {!contact.semInteresse ? (
          <div>
            <dt>Liderança</dt>
            <dd>
              {contact.liderDeCelula
                ? "Líder de célula"
                : contact.aptoLider
                  ? "Apto a liderar (sem célula)"
                  : "—"}
            </dd>
          </div>
        ) : null}
        <div>
          <dt>Presenças em célula</dt>
          <dd className="num">{contact.presencasCelula}</dd>
        </div>
        <div>
          <dt>Decisão por Jesus</dt>
          <dd>{contact.aceitouJesus ? "Sim" : "Não"}</dd>
        </div>
        {contact.email ? (
          <div>
            <dt>E-mail</dt>
            <dd>{contact.email}</dd>
          </div>
        ) : null}
        </dl>
      </details>

      {canEdit && !isArquivada ? (
        <details className="people-disclosure">
          <summary>Mais ações</summary>
          {!cellId ? (
            <button type="button" className="btn btn-block" onClick={onEdit} disabled={busy}>
              Editar dados
            </button>
          ) : null}
          <button type="button" className="btn btn-danger btn-block" onClick={onArchive} disabled={busy}>
            <Icon name="lock" /><span>Arquivar pessoa</span>
          </button>
        </details>
      ) : null}
    </div>
  );
}
