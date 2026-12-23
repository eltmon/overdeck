import { ChevronDown, ChevronRight } from 'lucide-react';
import successorStyles from './styles/conversation-successors.module.css';
import { memo, useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ForkModal } from './ForkModal';
import { ConversationRow } from './ConversationRow';
import { VirtualConversationRows, type ConversationFlatRow } from './VirtualConversationRows';
import { HiddenMachinesFooter } from './LinkedConversationRow';
import { buildConversationTree, conversationNeedsYou, groupSummary, preferredSuccessorId, sameGroupLinks, type ConversationTreeNode } from './conversation-tree';
import { partitionConversationSections, SECTION_ORDER, snoozePresets, type ConversationSectionId } from './conversation-triage';
import { countConversations, originEmptyText, splitTreeByOrigin } from './conversation-origin';
import { ConversationOriginNotice } from './ConversationOriginNotice';
import type { ConversationOriginFilter } from '../palette-conversation-hits';
import { useConversationMutations, type ConversationMutations } from './useConversationMutations';
import { useDashboardStore } from '../../lib/store';
import { useConversationPendingInputRows, usePendingAgentRequestDecisions, withPendingAgentRequests, withPendingPaneChoices } from '../../lib/useDecisions';
import { useNow } from '../../hooks/useNow';
import { conversationListPollMs } from '../chat/sessionStartSignal';
import type { ContextUsage } from '../chat/chat-types';
import styles from './styles/command-deck.module.css';
import { fetchWithTimeout } from '../../lib/apiFetch';
import { fetchRegisteredProjects } from './UnknownProjectState';
import { MenuItemButton, MenuOverlay, MenuSurface } from '../shared/ContextMenu';
import { groupNodesByProject, ProjectGroupHeader, type ConversationProjectRef } from './conversationProjectGroups';
import type { ConversationChangeTotals, LinkedConversationFields, PullRequestLink } from '@overdeck/contracts';

// ─── Types ────────────────────────────────────────────────────────────────────

/** PAN-4650 D-4650-3: the fields a linked row (owned by another machine) carries. */
type LinkedRowFields = Partial<Omit<LinkedConversationFields, 'origin'>> & {
  gitOrigin?: string | null;
  pullable?: boolean;
  /** When the saved copy of a linked row was last settled. */
  savedCopyAt?: string | null;
  /** Where the owner pulled this conversation from (finds a released copy's continuation). */
  pulledFrom?: { environmentId: string; nativeSessionId: string } | null;
};

export interface Conversation extends LinkedRowFields {
  id: number;
  name: string;
  tmuxSession: string;
  status: 'active' | 'ended';
  cwd: string;
  issueId: string | null;
  createdAt: string;
  endedAt: string | null;
  lastAttachedAt: string | null;
  /** Transcript mtime from the list enrichment. Null until a transcript exists. */
  lastActivityAt?: string | null;
  sessionAlive: boolean;
  /** PAN-4268: where Claude Code sends typed input, read from its agent selector. Absent when not checked. */
  inputTarget?: 'main' | { subagent: string } | 'unknown';
  isWorking?: boolean;
  /** Tool name currently executing (e.g. "Bash", "Read"). Null when idle or not in a tool call. */
  currentTool?: string | null;
  runningBackgroundTaskCount?: number; // PAN-7020: running background Bash tasks (live Claude Code rows)
  /** Transcript mtime when an ACP turn has remained open without activity for five minutes. */
  stalledSince?: string | null;
  isFavorited?: boolean;
  /** Absolute path to the Claude Code JSONL session file. Null until discovered. Legacy fallback. */
  sessionFile?: string | null;
  /** Claude Code session UUID. Immutable for the lifetime of the conversation. */
  claudeSessionId?: string | null;
  /** Human-readable title, auto-set from first message. Null until first message sent. */
  title?: string | null;
  /** How the title was set: 'auto', 'ai', or 'manual'. */
  titleSource?: 'auto' | 'ai' | 'manual' | null;
  /** Original auto-generated title seed. */
  titleSeed?: string | null;
  /** Cached total cost in USD (cache-discount aware). */
  totalCost?: number;
  /** Cached total token throughput (input + output + cache read/write). */
  totalTokens?: number;
  /** Model used for this conversation. Null until backfilled from session file. */
  model?: string | null;
  /** Harness used to spawn this conversation. */
  harness?: 'claude-code' | 'pi' | 'ohmypi' | 'codex' | 'acp' | 'kimi-code' | 'opencode' | 'muse' | 'prime-agent' | 'grok' | 'antigravity' | null;
  /** Effort level used when spawning this conversation. */
  effort?: string | null;
  /** Async fork provisioning status. Null = not a fork or completed. */
  forkStatus?: string | null;
  /** Error message when forkStatus='failed'. */
  forkError?: string | null;
  /** Error message when background spawn failed (quota, auth, etc.). Null = spawned OK. */
  spawnError?: string | null;
  /** True when a Overdeck-native compaction is actively running for this conversation. */
  compacting?: boolean;
  /** Delivery method: auto (try channels, fallback tmux), channels (strict), tmux (always tmux). */
  deliveryMethod?: 'auto' | 'channels' | 'tmux' | 'supervisor' | null;
  contextUsage?: ContextUsage | null;
  /** Agent-authored handoff document path for handoff-fork targets. */
  handoffDocPath?: string | null;
  /** Target conversation id created from this source's handoff. */
  handoffTargetConvId?: number | null;
  /** Reason a requested handoff fork downgraded to summary mode. */
  forkFallbackReason?: string | null;
  /** PAN-1458: if this conv was cleared via Claude Code's /clear, the sibling conv that continues it. */
  clearedToConvId?: number | null;
  /** PAN-5293 F-D15: the last 24 h's file-change totals (absent when nothing changed). */
  changeTotals?: ConversationChangeTotals;
  /** PAN-1523: current git branch at cwd, null when cwd is not a git repo. */
  branch?: string | null;
  /** PAN-1523: true when cwd is a secondary git worktree (not the primary checkout). */
  isWorktree?: boolean;
  /** PAN-3822: the effective linked pull request (explicit before branch-detected), from its stored snapshot. */
  pullRequest?: PullRequestLink | null;
  /** PAN-3822: number of live (non-dismissed) pull-request links. */
  pullRequestCount?: number;
  /** PAN-4657: the earliest nextRunAt among this conversation's enabled schedules, null if none. */
  nextScheduledRunAt?: string | null;
  /** PAN-4657: number of enabled schedules on this conversation. */
  scheduleCount?: number;
  /** PAN-4639: operator triage state. Null/absent = not settled / not snoozed. */
  settledAt?: string | null;
  settleReason?: 'manual' | 'merge' | 'idle' | null;
  snoozedUntil?: string | null;
  /** PAN-4653: per-conversation auto-settle-on-merge override. Absent = inherit. */
  autoSettleOverride?: 'on' | 'off' | 'inherit';
  /** PAN-1520 — unified pending-input surfaces (same shape as AgentSnapshot). */
  pendingInputCount?: number;
  pendingInputKinds?: ReadonlyArray<string>;
  approvalWaitingSince?: string; // PAN-7057: a tool call has waited for permission since then
  pendingAskUserQuestion?: {
    toolUseId: string;
    askedAt: string;
    questions: ReadonlyArray<{
      question: string;
      header?: string;
      multiSelect?: boolean;
      options: ReadonlyArray<{ label: string; description?: string }>;
    }>;
  };
  /** True when this conversation had activity but its transcript file no longer
   *  exists on disk — its history was lost (e.g. 2026-07-05 conv-* dir cleanup). */
  transcriptMissing?: boolean;
  /** True when the live session is parked on a boot-blocking TUI screen (Claude
   *  first-run onboarding, trust dialog) that only the terminal can answer. */
  needsTerminal?: boolean;
  /** PAN-7006: the first message was delivered but no turn started (no transcript
   *  after the grace period); the text may sit unsent in the composer. */
  firstMessageUnsent?: boolean;
  /** PAN-4223: legacy id of the launching (lane) or source (successor) conversation. Null = root. */
  parentConversationId?: number | null;
  parentConversationName?: string | null;
  originalParentConversationUuid?: string | null;
  originalParentConversationId?: number | null;
  originalParentLabel?: string | null;
  directSuccessorCount?: number;
  /** PAN-4223: gauntlet lane facts; null unless the row is a lane. */
  gauntletRun?: string | null;
  laneKey?: string | null;
  laneRole?: 'builder' | 'critic' | 'verifier' | 'play' | 'orchestrator' | null;
  laneIteration?: number | null;
  laneReport?: { seq: number; at: string; status: 'done' | 'blocked' | 'failed'; verdict?: string | null } | null;
  /** PAN-4223 D26: legacy id of the builder row a critic or verifier lane judges. */
  criticOfConversationId?: number | null;
  /** Critic and verifier lanes: the verdict, or `pending` before a done report. */
  laneVerdict?: { value: string; defects: number | null } | null;
  /** Builder lanes: the newest critic verdict for this iteration. */
  laneLatestVerdict?: { value: string; defects: number | null; criticId: number | null; criticRoute: string } | null;
  /** PAN-1990: the projects/workspaces registry row this conversation belongs to. Null for pre-migration rows. */
  workspaceId?: string | null;
  /** PAN-1577: explicit project assignment override. Null = fall back to deriving the project from cwd. */
  projectKey?: string | null;
  /** PAN-6825: who started the conversation; absent reads as unknown. */
  startedBy?: 'operator' | 'agent' | 'pipeline' | 'unknown';
  /** PAN-4436: 'vault' = a read-only Session Vault browse copy owned by another machine; PAN-4650: 'linked' = a live row another machine owns. */
  origin?: 'local' | 'vault' | 'linked';
  /** PAN-4436: the owning machine's label for a browse copy. */
  vaultOwnerLabel?: string | null;
  /** PAN-4447: this row's native file moved to another machine, or saved a local P-6 fork of a record another machine now owns. Null for a vault browse row or when neither applies. */
  vaultContinuity?:
    | { kind: 'continued-elsewhere'; vaultId: string; ownerLabel: string }
    | { kind: 'forked-locally'; forkVaultId: string; parentVaultId: string; parentOwnerLabel: string }
    | null;
}

export type VaultContinuity = NonNullable<Conversation['vaultContinuity']>;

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

export async function fetchConversations(): Promise<Conversation[]> {
  const res = await fetchWithTimeout('/api/conversations');
  if (!res.ok) throw new Error('Failed to fetch conversations');
  return res.json();
}

/** PAN-6485: coalesce bursts of conversation.created events (e.g. gauntlet lane launches) into one refetch. */
export const CONVERSATION_CREATED_INVALIDATE_DEBOUNCE_MS = 750;

export async function updateConversationTitle(name: string, title: string): Promise<void> {
  const res = await fetch(`/api/conversations/${encodeURIComponent(name)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  });
  if (!res.ok) throw new Error('Failed to update conversation title');
}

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
}

/** The sections the 'active' scope shows. */
const ACTIVE_SECTION_ORDER: readonly ConversationSectionId[] = ['needsYou', 'inbox'];

// ─── Component ────────────────────────────────────────────────────────────────

/** Stable fallback so the memoized list items keep equal props before projects load. */
const EMPTY_PROJECTS: Awaited<ReturnType<typeof fetchRegisteredProjects>> = [];

/** PAN-4223 D18: localStorage key holding the top-level names the viewer collapsed. */
export const GROUPS_COLLAPSED_STORAGE_KEY = 'commandDeck.groups.collapsed';

function readCollapsedGroups(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(GROUPS_COLLAPSED_STORAGE_KEY) ?? '[]');
    return new Set(Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeCollapsedGroups(names: ReadonlySet<string>): void {
  try {
    localStorage.setItem(GROUPS_COLLAPSED_STORAGE_KEY, JSON.stringify([...names]));
  } catch {
    // Storage unavailable (private window, blocked site data): collapse still works for this view.
  }
}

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

// ─── List item (PAN-4560) ─────────────────────────────────────────────────────
//
// One flat list entry: a top-level row with its group toggle, or (PAN-6485) one
// nested child/lane row (`node.depth > 0`). Children are separate virtual rows,
// so expanding a 100-lane group mounts only the visible ones.
// `buildConversationTree` rebuilds every node on each list poll, but the query
// cache keeps unchanged conversation objects identical. `itemPropsEqual`
// compares what the item renders (the conversations by reference, the tree
// markers and each row's selected state), so a poll in which one conversation
// changed re-renders only that conversation's item. It lives in this file
// because ConversationRow and useConversationMutations import from here, and a
// separate module would add import cycles.

type RegisteredProject = React.ComponentProps<typeof ConversationRow>['registeredProjects'];

interface ConversationListItemProps {
  node: ConversationTreeNode<Conversation>;
  /** PAN-4639: which section this top-level row renders in (D6). */
  section: ConversationSectionId;
  collapsed: boolean;
  isSelected: boolean;
  /** PAN-6485: whether this top-level row owns a group toggle. */
  hasDescendants: boolean;
  /** PAN-6485: the group toggle's counts text (empty when `hasDescendants` is false). */
  summaryText: string;
  parentLabel?: string;
  latest?: boolean;
  onSelectConversation: (name: string) => void;
  /** PAN-4639 D14: multi-select click handling for the top-level row. */
  onRowClick: (event: React.MouseEvent, name: string) => void;
  /** PAN-4639 D14: whether the top-level row is part of the current multi-selection. */
  isMultiSelected: boolean;
  onToggleGroup: (node: ConversationTreeNode<Conversation>) => void;
  mutations: ConversationMutations;
  registeredProjects: RegisteredProject;
  /** PAN-5343 H-D3: the project mark shown before the title, outside the grouped Inbox. */
  markProjectKey?: string;
  markName?: string;
  /** PAN-5343 H-D18: the split leaf showing this row's conversation. */
  paneSlot?: number;
  onOpenBeside?: (name: string) => void;
  onOpenInProject?: (name: string) => void;
  dragDeckKey?: string;
}

/** The non-zero group counts, in the order the PRD fixes (WI-10 step 3). */
function groupSummaryText(node: ConversationTreeNode<Conversation>): string {
  const summary = groupSummary(node);
  const parts: string[] = [];
  if (summary.successors > 0) parts.push(`${summary.successors} ${summary.successors === 1 ? 'successor' : 'successors'}`);
  if (summary.lanes > 0) parts.push(`${summary.lanes} ${summary.lanes === 1 ? 'lane' : 'lanes'}`);
  if (summary.working > 0) parts.push(`${summary.working} working`);
  if (summary.needsYou > 0) parts.push(`${summary.needsYou} needs you`);
  if (summary.reported > 0) parts.push(`${summary.reported} reported`);
  return parts.join(' · ');
}

function ConversationListItemImpl({
  node,
  section,
  collapsed,
  isSelected,
  hasDescendants,
  summaryText,
  parentLabel,
  latest,
  onSelectConversation,
  onRowClick,
  isMultiSelected,
  onToggleGroup,
  mutations,
  registeredProjects,
  markProjectKey,
  markName,
  paneSlot,
  onOpenBeside,
  onOpenInProject,
  dragDeckKey,
}: ConversationListItemProps) {
  if (node.depth > 0) {
    return (
      <div data-section={section} className={node.depth === 2 ? successorStyles.convTreeDepth2 : successorStyles.convTreeDepth1}>
        <ConversationRow
          conv={node.conv}
          variant={node.conv.laneKey ? "nested" : "successor"}
          parentLabel={parentLabel}
          latest={latest}
          isSelected={isSelected}
          onSelect={onSelectConversation}
          mutations={mutations}
          registeredProjects={registeredProjects}
          flattenedFrom={node.flattenedFrom}
          criticOf={node.criticOf}
        />
      </div>
    );
  }
  return (
    <div data-section={section}>
      <ConversationRow
        conv={node.conv}
        isSelected={isSelected}
        onSelect={onSelectConversation}
        onRowClick={onRowClick}
        isMultiSelected={isMultiSelected}
        mutations={mutations}
        registeredProjects={registeredProjects}
        orphanOf={node.orphanOf}
        parentLabel={parentLabel}
        markProjectKey={markProjectKey}
        markName={markName}
        paneSlot={paneSlot}
        onOpenBeside={onOpenBeside}
        onOpenInProject={onOpenInProject}
        dragDeckKey={dragDeckKey}
      />
      {hasDescendants && (
        <button
          type="button"
          className={successorStyles.convGroupToggle}
          aria-label={`${collapsed ? 'Show' : 'Hide'} ${summaryText} of ${node.conv.title ?? node.conv.name}`}
          aria-expanded={!collapsed}
          onClick={() => onToggleGroup(node)}
        >
          {collapsed ? <ChevronRight size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
          {summaryText}
        </button>
      )}
    </div>
  );
}

function itemPropsEqual(a: ConversationListItemProps, b: ConversationListItemProps): boolean {
  if (a.node.conv !== b.node.conv || a.node.orphanOf !== b.node.orphanOf) return false;
  if (a.node.depth !== b.node.depth || a.node.flattenedFrom !== b.node.flattenedFrom || a.node.criticOf !== b.node.criticOf) return false;
  if (a.parentLabel !== b.parentLabel || a.latest !== b.latest) return false;
  if (a.section !== b.section) return false;
  if (a.collapsed !== b.collapsed) return false;
  if (a.isSelected !== b.isSelected) return false;
  if (a.isMultiSelected !== b.isMultiSelected) return false;
  if (a.hasDescendants !== b.hasDescendants || a.summaryText !== b.summaryText) return false;
  if (a.markProjectKey !== b.markProjectKey || a.markName !== b.markName) return false;
  if (a.paneSlot !== b.paneSlot) return false;
  if (a.dragDeckKey !== b.dragDeckKey) return false;
  return (
    Object.is(a.onSelectConversation, b.onSelectConversation)
    && Object.is(a.onRowClick, b.onRowClick)
    && Object.is(a.onToggleGroup, b.onToggleGroup)
    && Object.is(a.mutations, b.mutations)
    && Object.is(a.registeredProjects, b.registeredProjects)
    && Object.is(a.onOpenBeside, b.onOpenBeside)
    && Object.is(a.onOpenInProject, b.onOpenInProject)
  );
}

const ConversationListItem = memo(ConversationListItemImpl, itemPropsEqual);

export function ConversationList({ selectedConversation, onSelectConversation, excludeIds, includeIds, scope = 'all', groupByProject, paneSlots, onOpenBeside, onOpenInProject, onOpenProject, deckKeyOf, originFilter = 'all', onShowAllOrigins }: ConversationListProps) {
  const shownSections = scope === 'active' ? ACTIVE_SECTION_ORDER : SECTION_ORDER;
  const [sort, setSort] = useState<SortOption>(loadSort);
  const [tab, setTab] = useState<ListTab>(loadTab);

  const [pendingFocus, setPendingFocus] = useState<string | null>(null);
  const mutations = useConversationMutations(selectedConversation, onSelectConversation, setPendingFocus);
  const queryClient = useQueryClient();

  const { data: conversations = [], isLoading } = useQuery({
    queryKey: ['conversations'],
    queryFn: fetchConversations,
    refetchInterval: (query) => conversationListPollMs(query.state.data ?? []),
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
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    }, CONVERSATION_CREATED_INVALIDATE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [conversationsListRevision, queryClient]);

  const handleSortChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    const v = e.target.value as SortOption;
    setSort(v);
    try { localStorage.setItem(SORT_STORAGE_KEY, v); } catch { /* ignore */ }
  }, []);

  const handleTabChange = useCallback((t: ListTab) => {
    setTab(t);
    try { localStorage.setItem(TAB_STORAGE_KEY, t); } catch { /* ignore */ }
  }, []);

  // PAN-4639 D5: snooze wake is decided client-side on every render; no
  // timer, no server job, no write.
  const now = useNow(30_000);

  // PAN-5541 D9: pending agent requests, folded into the owning conversation's
  // pendingInputKinds locally so it sorts into Needs you (no server change).
  const { decisions: agentRequests } = usePendingAgentRequestDecisions();
  // PAN-5681: pane choice menus (the usage-limit menu included) from the shared
  // pending-input feed, folded in the same way.
  const pendingInputRows = useConversationPendingInputRows();

  // ── Sorted, grouped, sectioned list ──────────────────────────────────────────
  const { sections, hiddenSections } = useMemo(() => {
    let filtered = withPendingPaneChoices(withPendingAgentRequests(conversations, agentRequests), pendingInputRows);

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
      sections: partitionConversationSections(split.shown, now.getTime()),
      hiddenSections: partitionConversationSections(split.hidden, now.getTime()),
    };
  }, [conversations, agentRequests, pendingInputRows, sort, tab, excludeIds, includeIds, now, originFilter, selectedConversation, groupByProject]);

  // PAN-4223 D18: per-viewer group collapse. Persisted: names the viewer
  // collapsed. Session-only: names the viewer expanded against the default.
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(readCollapsedGroups);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const isGroupCollapsed = useCallback((node: ConversationTreeNode<Conversation>) => {
    if (collapsedGroups.has(node.conv.name)) return true;
    if (expandedGroups.has(node.conv.name)) return false;
    return !node.descendants.some((child) => conversationNeedsYou(child.conv));
  }, [collapsedGroups, expandedGroups]);
  const toggleGroup = useCallback((node: ConversationTreeNode<Conversation>) => {
    const name = node.conv.name;
    const collapse = !isGroupCollapsed(node);
    setCollapsedGroups((previous) => {
      const next = new Set(previous);
      if (collapse) next.add(name);
      else next.delete(name);
      writeCollapsedGroups(next);
      return next;
    });
    setExpandedGroups((previous) => {
      const next = new Set(previous);
      if (collapse) next.delete(name);
      else next.add(name);
      return next;
    });
  }, [isGroupCollapsed]);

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

  const handleRowClick = useCallback((e: React.MouseEvent, name: string) => {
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

  if (isLoading) {
    return (
      <div className={styles.skeletonList}>
        <div className={styles.skeletonItem} />
        <div className={styles.skeletonItem} />
      </div>
    );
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
    const hasDescendants = node.descendants.length > 0;
    const collapsed = hasDescendants && isGroupCollapsed(node);
    const latestId = preferredSuccessorId(node);
    const labels = new Map([node, ...node.descendants].map(({ conv }) => [conv.id, conv.title ?? conv.name]));
    const itemFor = (row: ConversationTreeNode<Conversation>) => (
      <ConversationListItem
        node={row}
        parentLabel={labels.get(row.conv.parentConversationId ?? -1)}
        latest={row.conv.id === latestId}
        section={id}
        collapsed={row === node && collapsed}
        hasDescendants={row === node && hasDescendants}
        summaryText={row === node && hasDescendants ? groupSummaryText(node) : ''}
        isSelected={selectedConversation === row.conv.name}
        onSelectConversation={onSelectConversation}
        onRowClick={handleRowClick}
        isMultiSelected={row === node && selected.has(node.conv.name)}
        onToggleGroup={toggleGroup}
        mutations={mutations}
        registeredProjects={registeredProjects}
        markProjectKey={row === node ? mark?.key : undefined}
        markName={row === node ? mark?.label : undefined}
        paneSlot={row === node ? paneSlots?.get(node.conv.name) : undefined}
        onOpenBeside={onOpenBeside}
        onOpenInProject={onOpenInProject}
        dragDeckKey={row === node ? deckKeyOf?.(node.conv) : undefined}
      />
    );
    rendered.push({ key: `conv-${node.conv.id}`, conversationName: node.conv.name, estimate: hasDescendants ? 78 : 56, node: itemFor(node) });
    if (!hasDescendants) return;
    const visibleChildren = collapsed
      ? node.descendants.filter((child) => child.conv.name === selectedConversation)
      : node.descendants;
    for (const child of visibleChildren) {
      rendered.push({ key: `conv-${child.conv.id}`, conversationName: child.conv.name, estimate: child.conv.laneKey ? 32 : 66, node: itemFor(child) });
    }
  };

  // PAN-6446: section headers, project groups and rows flatten into one
  // virtualized list (estimates: headers 28 px, conversation rows 56 px).
  const conversationRows: ConversationFlatRow[] = shownSections.flatMap((id) => {
    const nodes = sectionsById.get(id)?.nodes ?? [];
    const rendered: ConversationFlatRow[] = [];

    if (id === 'needsYou' && nodes.length > 0) {
      rendered.push({ key: 'section-header-needsYou', estimate: 28, node: (
        <div
          className={`${styles.convSectionHeader} text-state-needs-you`}
          role="heading"
          aria-level={3}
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
        <button
          type="button"
          className={styles.convSectionHeader}
          aria-expanded={expanded}
          data-section={id}
          onClick={() => toggleSection(id)}
        >
          {`${expanded ? '▾' : '▸'} ${SECTION_LABELS[id]}`}
          <span className={styles.convSectionCount}> · {nodes.length}</span>
        </button>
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

  return (
    <div className={styles.conversationListWrapper} onKeyDown={handleKeyDown}>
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

      {/* List */}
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
        <VirtualConversationRows className={styles.conversationList} rows={conversationRows}
          pendingFocus={focusSectionToExpand ? null : pendingFocus} onFocusHandled={() => setPendingFocus(null)} />
      )}
      <HiddenMachinesFooter />

      {mutations.forkTarget && (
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
      )}
    </div>
  );
}
