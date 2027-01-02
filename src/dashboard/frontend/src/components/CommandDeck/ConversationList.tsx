import { memo, useState, useCallback, useMemo, useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ForkModal } from './ForkModal';
import { ConversationThreadRowImpl, threadRowPropsEqual } from './ConversationThreadRow';
import { VirtualConversationRows, type ConversationFlatRow } from './VirtualConversationRows';
import { HiddenMachinesFooter } from './LinkedConversationRow';
import { buildConversationTree, groupHasUnread, sameGroupLinks, type ConversationTreeNode } from './conversation-tree';
import { layoutThread, type ThreadRow } from './conversation-thread';
import { useArchivedChildren } from './useArchivedChildren';
import { ConversationDetailsCard } from './ConversationDetailsCard';
import { UnreadMark } from './UnreadMark';
import { useThreadOpenState } from './useThreadOpenState';
import { partitionConversationSections, SECTION_ORDER, snoozePresets, type ConversationSectionId, type HeldRoot } from './conversation-triage';
import { countConversations, originEmptyText, splitTreeByOrigin } from './conversation-origin';
import { ConversationOriginNotice } from './ConversationOriginNotice';
import type { ConversationOriginFilter } from '../palette-conversation-hits';
import { useConversationMutations } from './useConversationMutations';
import { useDashboardStore } from '../../lib/store';
import { useViewedConversations, withViewedRead } from '../../lib/conversationReadReports';
import { useConversationPendingInputRows, usePendingAgentRequestDecisions, withPendingAgentRequests, withPendingPaneChoices } from '../../lib/useDecisions';
import { useNow } from '../../hooks/useNow';
import { CONVERSATION_LIST_POLL_MS, conversationListPollMs } from '../chat/sessionStartSignal';
import { usePageStatusPolling } from '../../lib/pageStatusPush';
import { refetchWhenShown } from '../../lib/refetchWhenShown';
import type { Conversation } from './conversation-types';
import styles from './styles/command-deck.module.css';
import { fetchConversations } from '../../lib/conversationListFetch';
import { fetchRegisteredProjects } from './UnknownProjectState';
import { MenuItemButton, MenuOverlay, MenuSurface } from '../shared/ContextMenu';
import { ManagedBotHomeRows } from '../bots/chats-home-rows';
import { groupNodesByProject, ProjectGroupHeader, type ConversationProjectRef } from './conversationProjectGroups';

// ─── Types ────────────────────────────────────────────────────────────────────

export type { Conversation, VaultContinuity } from './conversation-types';

// ─── Sort types ───────────────────────────────────────────────────────────────

export type SortOption = 'lastActivity' | 'lastAccessed' | 'created' | 'alphabetical';
type ListTab = 'all' | 'favorites';

const SORT_LABELS: Record<SortOption, string> = {
  lastActivity: 'Last activity',
  lastAccessed: 'Last accessed',
  created: 'Created',
  alphabetical: 'Alphabetical',
};

const SORT_STORAGE_KEY = 'mc-conv-sort';
const TAB_STORAGE_KEY = 'mc-conv-tab';

function loadSort(): SortOption {
  try {
    const v = localStorage.getItem(SORT_STORAGE_KEY);
    if (v === 'lastActivity' || v === 'lastAccessed' || v === 'created' || v === 'alphabetical') {
      return v;
    }
  } catch {
    // ignore
  }
  return 'lastActivity';
}

function loadTab(): ListTab {
  try {
    const v = localStorage.getItem(TAB_STORAGE_KEY);
    if (v === 'favorites') return 'favorites';
  } catch {
    // ignore
  }
  return 'all';
}

// ─── API helpers ──────────────────────────────────────────────────────────────


/** PAN-6485: coalesce bursts of conversation.created events (e.g. gauntlet lane launches) into one refetch. */
export const CONVERSATION_CREATED_INVALIDATE_DEBOUNCE_MS = 750;

export { updateConversationTitle } from './conversation-api';

// ─── Sorting helpers ──────────────────────────────────────────────────────────

export function getSortKey(conv: Conversation, sort: SortOption): string | number {
  switch (sort) {
    case 'lastActivity':
      return conv.lastActivityAt ?? conv.lastAttachedAt ?? conv.createdAt;
    case 'lastAccessed':
      return conv.lastAttachedAt ?? '';
    case 'created':
      return conv.createdAt;
    case 'alphabetical':
      return (conv.title ?? conv.name).toLowerCase();
  }
}

export function sortConversations(convs: Conversation[], sort: SortOption): Conversation[] {
  return [...convs].sort((a, b) => {
    const ka = getSortKey(a, sort);
    const kb = getSortKey(b, sort);
    if (sort === 'alphabetical') {
      return (ka as string).localeCompare(kb as string);
    }
    if (!ka && !kb) return 0;
    if (!ka) return 1;
    if (!kb) return -1;
    return (kb as string).localeCompare(ka as string);
  });
}

// ─── Props ────────────────────────────────────────────────────────────────────

interface ConversationListProps {
  selectedConversation: string | null;
  onSelectConversation: (name: string | null) => void;
  excludeIds?: Set<number>;
  /** When provided, show only conversations whose id is in this set (PAN-1561
   * project scope). Applied after `excludeIds`. */
  includeIds?: Set<number>;
  /** PAN-5293 F-D13: 'active' shows only Needs you and Inbox; default 'all' shows all four sections. */
  scope?: 'active' | 'all';
  /**
   * PAN-5343 H-D3: the All projects list. Inbox rows render under one header
   * per project; rows in the other sections carry their project's mark.
   */
  groupByProject?: (conv: Conversation) => ConversationProjectRef;
  /** PAN-5343 H-D18: conversation name → 1-based split leaf, while the deck is split. */
  paneSlots?: ReadonlyMap<string, number>;
  /** PAN-5343 H-D5: Ctrl/Cmd+Click, the Beside control and the Open beside menu item. When absent, Ctrl/Cmd+Click toggles the multi-selection. */
  onOpenBeside?: (name: string) => void;
  /** PAN-5343 H-D5: the Open in its project menu item. */
  onOpenInProject?: (name: string) => void;
  /** PAN-5883: a grouped Inbox project header was activated; called with the registry key. Absent: headers are inert. */
  onOpenProject?: (projectKey: string) => void;
  /** PAN-5343 H-D8: a conversation's own project deck; when given, rows drag onto Stage panes. */
  deckKeyOf?: (conv: Conversation) => string;
  /** PAN-6825: the Mine / Agents / All filter; absent shows every origin. */
  originFilter?: ConversationOriginFilter;
  /** PAN-6825: the hidden-count control's Show all action. */
  onShowAllOrigins?: () => void;
  /** PAN-7110 WI-8: an archived row was clicked. Absent: the click goes to /conv/<id>. */
  onOpenArchived?: (conv: Conversation) => void;
  /** PAN-7480: the Favorites choice, when the caller keeps it; absent, the list keeps its own (`mc-conv-tab`). */
  favorites?: boolean;
  onFavoritesChange?: (favorites: boolean) => void;
  /** PAN-7480: more controls at the end of the control row. */
  controlsEnd?: ReactNode;
  /** PAN-8188: the Home of each managed bot above the list. */
  botHomes?: boolean;
  /** PAN-7480: given, the list fills its parent, the control row stays in place, and this element scrolls the rows. */
  rowsRef?: RefObject<HTMLDivElement | null>;
}

/** The sections the 'active' scope shows. */
const ACTIVE_SECTION_ORDER: readonly ConversationSectionId[] = ['needsYou', 'inbox'];

// ─── Component ────────────────────────────────────────────────────────────────

/** Stable fallback so the memoized list items keep equal props before projects load. */
const EMPTY_PROJECTS: Awaited<ReturnType<typeof fetchRegisteredProjects>> = [];

/** PAN-7110 WI-7: estimated row heights before measurement. */
function threadRowEstimate(row: ThreadRow<Conversation>): number {
  if (row.kind === 'lane') return 40;
  if (row.kind === 'branch') return 37;
  if (row.kind === 'archive-line' || row.kind === 'archive-state') return 22;
  const hasNote = Boolean(row.conv.approvalWaitingSince || row.conv.issueNeed || (row.conv.forkFallbackReason && !row.conv.forkStatus) || row.conv.transcriptMissing);
  return 43 + (row.summary ? 16 : 0) + (hasNote ? 15 : 0);
}

export { GROUPS_COLLAPSED_STORAGE_KEY } from './useThreadOpenState';

// ─── Sections (PAN-4639 D6, D9, D10) ───────────────────────────────────────────

const SECTION_LABELS: Record<ConversationSectionId, string> = {
  needsYou: 'Needs you',
  inbox: 'Inbox',
  snoozed: 'Snoozed',
  settled: 'Settled',
};

/** D10: only Snoozed and Settled have a collapse toggle. */
const COLLAPSIBLE_SECTIONS: ReadonlySet<ConversationSectionId> = new Set(['snoozed', 'settled']);

/** D10: the names the viewer expanded, against the collapsed-by-default state of Snoozed/Settled. */
const SECTIONS_EXPANDED_STORAGE_KEY = 'commandDeck.sections.expanded';

function readExpandedSections(): Set<ConversationSectionId> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SECTIONS_EXPANDED_STORAGE_KEY) ?? '[]');
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((id): id is ConversationSectionId => id === 'snoozed' || id === 'settled')
        : [],
    );
  } catch {
    return new Set();
  }
}

function writeExpandedSections(ids: ReadonlySet<ConversationSectionId>): void {
  try {
    localStorage.setItem(SECTIONS_EXPANDED_STORAGE_KEY, JSON.stringify([...ids]));
  } catch {
    // Storage unavailable (private window, blocked site data): collapse still works for this view.
  }
}

// ─── List item (PAN-4560, PAN-7110) ───────────────────────────────────────────
//
// One flat list entry per ThreadRow (conversation-thread.ts): a member, a lane,
// a side branch or an archived line. Rows are separate virtual rows, so
// opening a 100-lane group mounts only the visible ones. `buildConversationTree`
// rebuilds every node on each poll, but the query cache keeps unchanged
// conversation objects identical, and `threadRowPropsEqual` compares each row
// shallowly over all its keys, so a poll that changed one conversation
// re-renders only that conversation's row.

const ConversationThreadRow = memo(ConversationThreadRowImpl, threadRowPropsEqual);

export function ConversationList({ selectedConversation, onSelectConversation, excludeIds, includeIds, scope = 'all', groupByProject, paneSlots, onOpenBeside, onOpenInProject, onOpenProject, deckKeyOf, originFilter = 'all', onShowAllOrigins, onOpenArchived, favorites, onFavoritesChange, controlsEnd, botHomes = false, rowsRef }: ConversationListProps) {
  const shownSections = scope === 'active' ? ACTIVE_SECTION_ORDER : SECTION_ORDER;
  const [sort, setSort] = useState<SortOption>(loadSort);
  const [ownTab, setOwnTab] = useState<ListTab>(loadTab);
  const tab: ListTab = favorites === undefined ? ownTab : favorites ? 'favorites' : 'all';

  const [pendingFocus, setPendingFocus] = useState<string | null>(null);
  // PAN-7712: a thread that wakes under the mouse stays in Settled until the mouse leaves it, so a click never
  // hits the row that moved up. The user's own Settle, Unsettle or Snooze moves it at once.
  const [held, setHeld] = useState<HeldRoot | null>(null);
  const mutations = useConversationMutations(selectedConversation, onSelectConversation, setPendingFocus, () => setHeld(null));
  const queryClient = useQueryClient();

  const listPolling = usePageStatusPolling('conversations', CONVERSATION_LIST_POLL_MS);
  const { data: conversations = [], isLoading } = useQuery({
    queryKey: ['conversations'],
    queryFn: fetchConversations,
    ...listPolling,
    // A row that starts or forks is read every 1 or 2 s, also while the server announces changes (PAN-7355).
    refetchInterval: (query) => {
      const pollMs = conversationListPollMs(query.state.data ?? []);
      return pollMs === CONVERSATION_LIST_POLL_MS ? listPolling.refetchInterval : pollMs;
    },
  });

  // Registered projects for each row's Move submenu (PAN-1577) — one shared
  // query for the whole list, same key the Sidebar/CommandDeck use.
  const { data: registeredProjects = EMPTY_PROJECTS } = useQuery({
    queryKey: ['registered-projects'],
    queryFn: fetchRegisteredProjects,
    staleTime: 60000,
  });

  // Refresh the list shortly after a conversation is created (the server's
  // `conversation.created` event bumps this revision). PAN-6485: debounced
  // 750 ms so a burst of lane launches costs one refetch; creators in this tab
  // also invalidate directly after their own POST.
  const conversationsListRevision = useDashboardStore((s) => s.conversationsListRevision);
  useEffect(() => {
    if (conversationsListRevision <= 0) return;
    const timer = setTimeout(() => {
      refetchWhenShown(queryClient, { queryKey: ['conversations'] });
    }, CONVERSATION_CREATED_INVALIDATE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [conversationsListRevision, queryClient]);

  const handleSortChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    const v = e.target.value as SortOption;
    setSort(v);
    try { localStorage.setItem(SORT_STORAGE_KEY, v); } catch { /* ignore */ }
  }, []);

  const handleTabChange = (t: ListTab) => {
    if (onFavoritesChange) {
      onFavoritesChange(t === 'favorites');
      return;
    }
    setOwnTab(t);
    try { localStorage.setItem(TAB_STORAGE_KEY, t); } catch { /* ignore */ }
  };

  // PAN-4639 D5: snooze wake is decided client-side on every render; no
  // timer, no server job, no write.
  const now = useNow(30_000);

  // PAN-5541 D9: pending agent requests, folded into the owning conversation's
  // pendingInputKinds locally so it sorts into Needs you (no server change).
  const { decisions: agentRequests } = usePendingAgentRequestDecisions();
  // PAN-5681: pane choice menus (the usage-limit menu included) from the shared
  // pending-input feed, folded in the same way.
  const pendingInputRows = useConversationPendingInputRows();
  // PAN-7135: a conversation in view shows no unread mark; its report is on the way.
  const viewed = useViewedConversations((s) => s.viewed);

  // ── Sorted, grouped, sectioned list ──────────────────────────────────────────
  const { sections, hiddenSections } = useMemo(() => {
    let filtered = withPendingPaneChoices(withPendingAgentRequests(withViewedRead(conversations, viewed), agentRequests), pendingInputRows);

    if (excludeIds && excludeIds.size > 0) {
      filtered = filtered.filter((c) => !excludeIds.has(c.id));
    }

    if (includeIds) {
      filtered = filtered.filter((c) => includeIds.has(c.id));
    }

    if (tab === 'favorites') {
      filtered = filtered.filter((c) => c.isFavorited);
    }

    const isActive = (c: Conversation) => c.sessionAlive || (c.forkStatus && c.forkStatus !== 'failed');
    const active = sortConversations(
      filtered.filter((c) => isActive(c)),
      sort,
    );
    const inactive = sortConversations(
      filtered.filter((c) => !isActive(c)),
      sort,
    );

    const keepLink = groupByProject ? sameGroupLinks((c: Conversation) => groupByProject(c).key) : undefined;
    const split = splitTreeByOrigin(buildConversationTree([...active, ...inactive], keepLink), originFilter, selectedConversation);
    return {
      sections: partitionConversationSections(split.shown, now.getTime(), held),
      hiddenSections: partitionConversationSections(split.hidden, now.getTime()),
    };
  }, [conversations, viewed, agentRequests, pendingInputRows, sort, tab, excludeIds, includeIds, now, originFilter, selectedConversation, groupByProject, held]);

  // PAN-4223 D18, PAN-7110 WI-5: per-viewer open and closed groups. Closed
  // names persist; names the viewer opened against the default are session-only.
  const { isOpen: isThreadOpen, toggle: toggleThread, archivedOpen, toggleArchived } = useThreadOpenState();
  // PAN-7110 WI-8: one read per open archived line, and none while every line is closed (NFR-3).
  const archived = useArchivedChildren(conversations
    .filter((conv) => archivedOpen.has(conv.name) && (conv.archivedChildCount ?? 0) > 0)
    .map((conv) => ({ name: conv.name, archivedChildCount: conv.archivedChildCount ?? 0 })));
  const toggleThreadRow = useCallback(
    (row: ThreadRow<Conversation>) => toggleThread(row.conv.name, row.expanded === true),
    [toggleThread],
  );

  // PAN-4639 D10: Snoozed and Settled are collapsed by default; expansion is
  // persisted per viewer.
  const [expandedSections, setExpandedSections] = useState<Set<ConversationSectionId>>(readExpandedSections);
  const toggleSection = useCallback((id: ConversationSectionId) => {
    setExpandedSections((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      writeExpandedSections(next);
      return next;
    });
  }, []);

  // Reveal the target's section, including a nested parent after bulk detach.
  const focusSection = pendingFocus ? sections.find(({ id, nodes }) => shownSections.includes(id)
    && nodes.some(({ conv, descendants }) => conv.name === pendingFocus
      || descendants.some((child) => child.conv.name === pendingFocus)))?.id : undefined;
  const focusSectionToExpand = focusSection && COLLAPSIBLE_SECTIONS.has(focusSection)
    && !expandedSections.has(focusSection) ? focusSection : null;
  useEffect(() => {
    if (!focusSectionToExpand) return;
    const active = document.activeElement;
    if (active && active !== document.body
      && active.closest('[data-conversation-name]')?.getAttribute('data-conversation-name') !== pendingFocus) {
      setPendingFocus(null); return;
    }
    setExpandedSections(previous => {
      const next = new Set(previous).add(focusSectionToExpand);
      writeExpandedSections(next);
      return next;
    });
  }, [focusSectionToExpand, pendingFocus]);

  // PAN-4639 WI-9 (D11): Cmd/Ctrl+Z undoes the last triage change while the
  // list has focus, unless the user is typing (rename input, etc.).
  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const isEditable = !!target.closest('input, textarea, select, [contenteditable="true"]');
    if (e.key === 'Escape') {
      // A menu of the list took it; its keys bubble here through the React tree.
      if (e.defaultPrevented) return;
      setSelected((previous) => (previous.size > 0 ? new Set() : previous));
      anchorRef.current = null;
      return;
    }
    if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.key.toLowerCase() !== 'z') return;
    if (isEditable) return;
    if (mutations.undoLastTriage()) e.preventDefault();
  }, [mutations]);

  // PAN-4639 WI-10 (D14): Cmd/Ctrl-click toggles one row and sets the anchor;
  // Shift-click ranges from the anchor over the visible top-level rows in
  // render order (collapsed sections excluded); a plain click clears the
  // selection and opens the row. `anchor` lives in a ref, not state, because
  // it never renders — keeping it out of state keeps handleRowClick's
  // identity stable across unrelated polls (NFR-4).
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const anchorRef = useRef<string | null>(null);
  const visibleTopLevelNamesRef = useRef<string[]>([]);
  const [bulkSnoozeOpen, setBulkSnoozeOpen] = useState(false);
  // PAN-7110 WI-11: the row checkbox and the Select menu item toggle one root and set the anchor.
  // Made once (setSelected is stable), so the memoized rows keep equal props.
  const [togglePicked] = useState(() => (name: string) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
    anchorRef.current = name;
  });

  const handleRowClick = useCallback((e: React.MouseEvent | React.KeyboardEvent, name: string) => {
    const names = visibleTopLevelNamesRef.current;
    if (e.shiftKey && anchorRef.current !== null) {
      const anchorIndex = names.indexOf(anchorRef.current);
      const clickedIndex = names.indexOf(name);
      if (anchorIndex !== -1 && clickedIndex !== -1) {
        const [start, end] = anchorIndex <= clickedIndex ? [anchorIndex, clickedIndex] : [clickedIndex, anchorIndex];
        const range = names.slice(start, end + 1);
        setSelected((previous) => new Set([...previous, ...range]));
        return;
      }
    }
    // PAN-5343 H-D5: with an opener, Ctrl/Cmd+Click opens beside and selects nothing.
    if (onOpenBeside && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
      onOpenBeside(name);
      return;
    }
    if (e.metaKey || e.ctrlKey || e.shiftKey) {
      setSelected((previous) => {
        const next = new Set(previous);
        if (next.has(name)) next.delete(name);
        else next.add(name);
        return next;
      });
      anchorRef.current = name;
      return;
    }
    setSelected(new Set());
    anchorRef.current = null;
    onSelectConversation(name);
  }, [onSelectConversation, onOpenBeside]);

  const clearSelection = useCallback(() => {
    setSelected(new Set());
    anchorRef.current = null;
  }, []);

  const bulkLabel = useCallback((verb: string, count: number) => `${verb} ${count} conversation${count === 1 ? '' : 's'}`, []);

  const bulkSettle = useCallback(() => {
    const names = [...selected];
    if (names.length === 0) return;
    mutations.triage({ updates: names.map((name) => ({ name, settled: true })), label: bulkLabel('Settled', names.length) });
    clearSelection();
  }, [selected, mutations, bulkLabel, clearSelection]);

  const bulkUnsettle = useCallback(() => {
    const names = [...selected];
    if (names.length === 0) return;
    mutations.triage({ updates: names.map((name) => ({ name, settled: false })), label: `Moved ${names.length} conversation${names.length === 1 ? '' : 's'} to Inbox` });
    clearSelection();
  }, [selected, mutations, clearSelection]);

  const bulkSnooze = useCallback((until: Date) => {
    const names = [...selected];
    if (names.length === 0) return;
    mutations.triage({ updates: names.map((name) => ({ name, snoozedUntil: until.toISOString() })), label: bulkLabel('Snoozed', names.length) });
    setBulkSnoozeOpen(false);
    clearSelection();
  }, [selected, mutations, bulkLabel, clearSelection]);

  // PAN-7480: with `rowsRef` the scroller is the same element while the list loads and after, so its caller can attach to it once.
  const frame = (controls: ReactNode, rows: ReactNode, dialogs?: ReactNode) => (
    <div className={rowsRef ? styles.conversationPane : styles.conversationListWrapper} onKeyDown={handleKeyDown}>
      {controls}
      {rowsRef
        ? <div ref={rowsRef} data-testid="left-column-conversations" className={styles.conversationPaneRows}><div>{rows}</div></div>
        : rows}
      {dialogs}
    </div>
  );

  if (isLoading) {
    const skeleton = (
      <div className={styles.skeletonList}>
        <div className={styles.skeletonItem} />
        <div className={styles.skeletonItem} />
      </div>
    );
    return rowsRef ? frame(null, skeleton) : skeleton;
  }

  const favCount = conversations.filter((c) => c.isFavorited).length;

  const sectionsById = new Map(sections.map((section) => [section.id, section]));
  const needsYouCount = sectionsById.get('needsYou')?.nodes.length ?? 0;
  const inboxCount = sectionsById.get('inbox')?.nodes.length ?? 0;
  const snoozedCount = sectionsById.get('snoozed')?.nodes.length ?? 0;
  const settledCount = sectionsById.get('settled')?.nodes.length ?? 0;
  const totalCount = needsYouCount + inboxCount + snoozedCount + settledCount;
  // D10: Needs you and Inbox both quiet, but something is parked — say so instead
  // of the generic "No conversations yet" message, which would be misleading.
  const showInboxClear = needsYouCount === 0 && inboxCount === 0 && (snoozedCount > 0 || settledCount > 0);
  const hiddenCount = countConversations(hiddenSections.flatMap(({ id, nodes }) => shownSections.includes(id) ? nodes : []));
  const emptiedByOrigin = hiddenSections.some(({ nodes }) => nodes.length > 0);

  // PAN-5343 H-D3: in the All projects list the Inbox renders grouped by project.
  const inboxGroups = groupByProject
    ? groupNodesByProject(sectionsById.get('inbox')?.nodes ?? [], groupByProject)
    : null;
  const sectionNodes = (id: ConversationSectionId) =>
    id === 'inbox' && inboxGroups ? inboxGroups.flatMap((group) => group.nodes) : sectionsById.get(id)?.nodes ?? [];

  // D14: the visible top-level rows in render order, collapsed sections
  // excluded — Shift-click ranges over exactly this list.
  visibleTopLevelNamesRef.current = shownSections.flatMap((id) => {
    if (COLLAPSIBLE_SECTIONS.has(id) && !expandedSections.has(id)) return [];
    return sectionNodes(id).map((node) => node.conv.name);
  });

  // PAN-6485: a top-level row and each of its visible children/lanes become
  // separate flat rows, so the virtual list mounts only the lanes in view.
  const appendNodeRows = (
    rendered: ConversationFlatRow[],
    node: ConversationTreeNode<Conversation>,
    id: ConversationSectionId,
    withMark: boolean,
  ) => {
    const mark = withMark && groupByProject ? groupByProject(node.conv) : undefined;
    // D-7: the Favorites tab shows no archived line.
    const rows = layoutThread(node, {
      isOpen: isThreadOpen,
      selectedName: selectedConversation,
      showArchived: tab !== 'favorites',
      archivedOpen,
      archivedChildren: archived.children,
    });
    for (const row of rows) {
      // Settle, multi-select, drag, the pane number and the project mark stay on the root only.
      const isRoot = row.conv === node.conv && row.kind === 'member';
      rendered.push({
        key: row.key,
        conversationName: row.conv.name,
        rootId: node.conv.id,
        estimate: threadRowEstimate(row),
        // The loading or error row of an archived line is not a stop for the arrow keys.
        nav: row.kind === 'archive-state' ? undefined : {
          level: row.level,
          expanded: row.expanded,
          toggle: () => (row.kind === 'archive-line' ? toggleArchived(row.conv.name) : toggleThreadRow(row)),
        },
        node: (
          <ConversationThreadRow
            row={row}
            section={id}
            isSelected={selectedConversation === row.conv.name}
            onSelectConversation={onSelectConversation}
            onRowClick={isRoot ? handleRowClick : undefined}
            isMultiSelected={isRoot && selected.has(node.conv.name)}
            picking={isRoot && selected.size > 0}
            onPick={isRoot ? togglePicked : undefined}
            onToggle={toggleThreadRow}
            mutations={mutations}
            registeredProjects={registeredProjects}
            markProjectKey={isRoot ? mark?.key : undefined}
            markName={isRoot ? mark?.label : undefined}
            paneSlot={isRoot ? paneSlots?.get(node.conv.name) : undefined}
            onOpenBeside={onOpenBeside}
            onOpenInProject={onOpenInProject}
            dragDeckKey={isRoot ? deckKeyOf?.(node.conv) : undefined}
            // Each archived handler reaches only its row kind, so other rows keep equal props.
            onToggleArchived={row.kind === 'archive-line' ? toggleArchived : undefined}
            onRetryArchived={row.kind === 'archive-state' && archived.children.get(row.conv.name)?.state === 'error' ? archived.retry : undefined}
            onOpenArchived={row.kind === 'archived' ? onOpenArchived : undefined}
          />
        ),
      });
    }
  };

  const holdRoot = (rootId: number | null) => {
    const root = sectionsById.get('settled')?.nodes.find((node) => node.conv.id === rootId)?.conv;
    setHeld((previous) => {
      if (!root) return null;
      if (previous?.id === root.id) return previous;
      return root.settledAt ? { id: root.id, settledAt: root.settledAt } : null;
    });
  };

  // PAN-6446: section headers, project groups and rows flatten into one
  // virtualized list (estimates: headers 28 px, conversation rows 56 px).
  const conversationRows: ConversationFlatRow[] = shownSections.flatMap((id) => {
    const nodes = sectionsById.get(id)?.nodes ?? [];
    const rendered: ConversationFlatRow[] = [];

    if (id === 'needsYou' && nodes.length > 0) {
      rendered.push({ key: 'section-header-needsYou', estimate: 28, node: (
        // PAN-8429: a tree holds only tree items. A header has no tab stop, and the arrow keys skip it.
        <div
          className={`${styles.convSectionHeader} text-state-needs-you`}
          role="treeitem"
          aria-level={1}
          aria-selected={false}
          data-section="needsYou"
        >
          {SECTION_LABELS.needsYou}
          <span className={styles.convSectionCount}> · {nodes.length}</span>
        </div>
      ) });
    }

    if (id === 'inbox' && showInboxClear) {
      rendered.push({ key: 'section-inbox-clear', estimate: 28, node: (
        <div className={styles.conversationEmpty} data-section="inbox">
          Inbox clear
        </div>
      ) });
    }

    if (COLLAPSIBLE_SECTIONS.has(id) && nodes.length > 0) {
      const expanded = expandedSections.has(id);
      rendered.push({ key: `section-header-${id}`, estimate: 28, node: (
        <div role="treeitem" aria-level={1} aria-selected={false}>
          <button
            type="button"
            className={styles.convSectionHeader}
            aria-expanded={expanded}
            data-section={id}
            onClick={() => toggleSection(id)}
          >
            {!expanded && nodes.some(groupHasUnread) && <UnreadMark inside />}
            {`${expanded ? '▾' : '▸'} ${SECTION_LABELS[id]}`}
            <span className={styles.convSectionCount}> · {nodes.length}</span>
          </button>
        </div>
      ) });
      if (!expanded) return rendered;
    }

    if (id === 'inbox' && inboxGroups) {
      for (const group of inboxGroups) {
        rendered.push({ key: `project-group-${group.key}`, estimate: 34, node: (
          <ProjectGroupHeader projectKey={group.key} label={group.label} working={group.working} onOpenProject={onOpenProject} />
        ) });
        for (const node of group.nodes) appendNodeRows(rendered, node, id, false);
      }
      return rendered;
    }

    for (const node of nodes) appendNodeRows(rendered, node, id, true);
    return rendered;
  });

  const sortMenu = (
    <select
      className={styles.convSortSelect}
      value={sort}
      onChange={handleSortChange}
      aria-label="Sort conversations"
      title="Sort conversations"
    >
      {(Object.keys(SORT_LABELS) as SortOption[]).map((opt) => (
        <option key={opt} value={opt}>{SORT_LABELS[opt]}</option>
      ))}
    </select>
  );

  return frame(
    <>
      {/* Controls bar: All/Favorites tabs + sort */}
      <div className={styles.conversationControls}>
        <div className={styles.convTabBar}>
          <button
            className={`${styles.convTab} ${tab === 'all' ? styles.convTabActive : ''}`}
            onClick={() => handleTabChange('all')}
          >
            All
          </button>
          <button
            className={`${styles.convTab} ${tab === 'favorites' ? styles.convTabActive : ''}`}
            onClick={() => handleTabChange('favorites')}
          >
            Favorites
            {favCount > 0 && <span className={styles.convTabCount}>{favCount}</span>}
          </button>
        </div>
        {controlsEnd ? <div className={styles.convControlsEnd}>{sortMenu}{controlsEnd}</div> : sortMenu}
      </div>

      {/* Bulk bar (PAN-4639 D15) */}
      {selected.size > 0 && (
        <div role="toolbar" aria-label="Selected conversations" className={styles.convBulkBar}>
          <span>{selected.size} selected</span>
          <button type="button" onClick={bulkSettle}>Settle</button>
          <button type="button" onClick={bulkUnsettle}>Unsettle</button>
          <span style={{ position: 'relative', display: 'inline-block' }}>
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={bulkSnoozeOpen}
              onClick={() => setBulkSnoozeOpen((open) => !open)}
            >
              Snooze
            </button>
            {bulkSnoozeOpen && (
              <>
                <MenuOverlay onClick={() => setBulkSnoozeOpen(false)} />
                <MenuSurface
                  aria-label="Snooze selected conversations"
                  onClose={() => setBulkSnoozeOpen(false)}
                  className="absolute left-0 top-full z-[1001] mt-1 min-w-[160px]"
                >
                  {snoozePresets(new Date()).map((preset) => (
                    <MenuItemButton key={preset.id} onClick={() => bulkSnooze(preset.until)}>
                      {preset.label}
                    </MenuItemButton>
                  ))}
                </MenuSurface>
              </>
            )}
          </span>
          <button type="button" onClick={clearSelection}>Clear</button>
        </div>
      )}

    </>,
    <>
      {botHomes && tab === 'all' && <ManagedBotHomeRows />}
      <ConversationOriginNotice filter={originFilter} count={hiddenCount} onShowAll={onShowAllOrigins} />
      {totalCount === 0 ? (
        <div className={styles.conversationEmpty}>
          {emptiedByOrigin
            ? originEmptyText(originFilter, tab === 'favorites')
            : tab === 'favorites'
              ? 'No favorites yet — hover a conversation and click ★ to star it.'
              : 'No conversations yet'}
        </div>
      ) : (
        <VirtualConversationRows className={styles.conversationList} rows={conversationRows} picking={selected.size > 0}
          pendingFocus={focusSectionToExpand ? null : pendingFocus} onFocusHandled={() => setPendingFocus(null)} onMouseOverRoot={holdRoot} />
      )}
      <HiddenMachinesFooter />
      {/* PAN-7110 WI-9: one details card for the whole list; archived children it shows are included. */}
      {/* The same agent-request and pane-choice overlays as the rows, so the card's status matches its row. */}
      <ConversationDetailsCard
        conversations={conversations}
        archivedRows={[...archived.children.values()].flatMap((entry) => entry.rows)}
        overlay={(rows) => withPendingPaneChoices(withPendingAgentRequests(rows, agentRequests), pendingInputRows)}
      />
    </>,
    mutations.forkTarget && (
        <ForkModal
          conversation={mutations.forkTarget}
          initialMode={mutations.forkTargetMode}
          initialFocus={mutations.forkTargetFocus}
          isPending={mutations.isForkPending}
          onClose={mutations.closeForkModal}
          onConfirm={(conv, launchModel, summaryModel, forkMode, localSummaryOnly, includeThinkingInSummary, title, launchHarness, summaryHarness, focus, handoffAuthor, handoffAuthorModel, handoffAuthorHarness, projectKey, handoffExtras) => {
            mutations.submitFork(conv, launchModel, summaryModel, forkMode, localSummaryOnly, includeThinkingInSummary, title, launchHarness, summaryHarness, focus, handoffAuthor, handoffAuthorModel, handoffAuthorHarness, projectKey, handoffExtras);
          }}
        />
      ),
  );
}
