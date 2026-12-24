/**
 * Cmd+K command palette for Overdeck.
 *
 * Opens on Cmd+K (macOS) / Ctrl+K (Linux/Windows).
 * Also opened from the desktop app via overdeckBridge.onMenuAction.
 *
 * Sections (in display order):
 *   - Actions / Orchestration / Navigation  — built-in dashboard actions
 *   - Commands                              — curated `pan <verb>` catalog (click to copy)
 *   - Active Workspaces / Issues / Running Agents
 *   - Conversations                         — semantic search with a server-side newest-first sort (`sort=recent`), toggle persisted at `overdeck.ui.paletteConversationsNewestFirst` (PAN-5677); a Mine / Agents / All filter (`origin=`), persisted at `overdeck.ui.paletteConversationsOrigin` (PAN-5849)
 *   - Memory / Observations                 — FTS over ~/.overdeck/memory
 */

import { useEffect, useMemo, useState, useCallback } from 'react';
import { Command } from 'cmdk';
import { toast } from 'sonner';
import {
  Play,
  Square,
  AlertTriangle,
  Settings,
  Terminal,
  FileText,
  FolderOpen,
  User,
  Zap,
  Bot,
  RefreshCw,
  ChevronRight,
  Brain,
  Sparkles,
  Eye,
  Loader2,
  MessageCircle,
  MessagesSquare,
  MessageSquarePlus,
  Clock,
  Power,
  Repeat,
} from 'lucide-react';
import { triggerEmergencyStop } from './EmergencyStopOverlay';
import { triggerShutdownDialog } from './ShutdownDialog';
import { openNewConversationDialog } from './newConversation/newConversationDialogStore';
import { useFleetSearchActions } from './palette-fleet-hits';
import { useFileProviderActions } from './palette/fileProvider';
import { gatherPrsAction } from './palette/gatherPrsAction';
import { anywherePaletteActions, ANYWHERE_PALETTE_GROUP } from './palette-anywhere-actions';
import { useModulePaletteActions } from './palette-module-actions';
import { useBrowserPaletteActions } from './palette-browser-actions';
import { rememberRunSession } from './workspace/WorkspaceActionBand';
import { isAgentRunningStatus } from '../lib/pipeline-state';
import { useDashboardStore, selectAgents, selectIssues } from '../lib/store';
import {
  isUserFacingWorkspace,
  sortWorkspaces,
  type WorkspaceRegistryRow,
} from './frame/workspaceRows';
import type { Issue, Agent } from '../types';
import {
  CONVERSATION_ORIGIN_FILTER_LABELS,
  CONVERSATION_ORIGIN_FILTERS,
  describeConversationHit,
  type ConversationHitChip,
  type ConversationOriginFilter,
  type ConversationPaletteOpenRequest,
  type PaletteConversationHit,
} from './palette-conversation-hits';

export type { ConversationPaletteOpenRequest } from './palette-conversation-hits';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface PaletteAction {
  id: string;
  label: string;
  description?: string;
  icon: React.ElementType;
  group: string;
  keywords?: string[];
  onSelect: () => void;
  destructive?: boolean;
  // Optional rich excerpt rendering (memory/observation results).
  excerptSegments?: ExcerptSegment[];
  // Optional structured metadata chips (rendered instead of `description`).
  meta?: Array<{ icon?: React.ElementType; text: string; pill?: boolean }>;
  // Sort hint within group: lower = earlier.
  rank?: number;
  sortTs?: string | null;
  /** Conversation match-tier band (title < text < path); newest-first sorts by this first (PAN-4358). */
  tier?: number;
  /**
   * Run the action without closing the palette. For in-palette affordances that
   * change what is listed rather than navigating away — e.g. expanding the
   * pipeline-worktrees row (PAN-3286 FR-13).
   */
  keepOpen?: boolean;
  /**
   * Scope chips this action appears under in addition to the one its `group`
   * implies. "New workspace…" belongs in Actions but is also what an operator
   * filtered to Workspaces is looking for (PAN-3330 FR-6b); listing it twice
   * in All would read as a duplicate, so it stays one row that answers to two
   * chips.
   */
  alsoScopes?: Array<Exclude<PaletteScope, 'all'>>;
}

interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
  onNavigate: (tab: string, issueId?: string) => void;
  onOpenConversationHit?: (hit: ConversationPaletteOpenRequest) => void | Promise<void>;
  /** PAN-2908 C-CONVO: preset scope on open (⌘J jumps to conversations). */
  initialScope?: PaletteScope;
  /** PAN-1990: activate a workspace-registry row and open its Workspace view. */
  onSelectWorkspace?: (workspaceId: string) => void;
  /** PAN-3330 FR-6b: open the New Workspace dialog. */
  onNewWorkspace?: () => void;
}

interface PanCommandEntry {
  name: string;
  description: string;
  group: string;
  keywords?: string[];
}

type ExcerptSegment = { kind: 'text' | 'match'; value: string };

interface PaletteSearchHit {
  kind: 'memory' | 'observation' | 'summary';
  id: string;
  projectId: string;
  workspaceId: string;
  issueId: string;
  timestamp: string;
  displayContent: string;
  excerpt: string;
  excerptSegments: ExcerptSegment[];
  tags: string[];
  docType: string;
  rank: number;
}

interface PaletteSearchResponse {
  memory: PaletteSearchHit[];
  observations: PaletteSearchHit[];
  summaries: PaletteSearchHit[];
  conversations: PaletteConversationHit[];
  /** PAN-5850: whether meaning-based conversation search ran for this query. */
  conversationSemantic?: { state: 'ok' } | { state: 'dropped'; reason: 'timed-out' | 'embed-failed' } | { state: 'building'; progressPercent: number } | { state: 'off' };
}

const EMPTY_AGENTS: Agent[] = [];
const EMPTY_ISSUES: Issue[] = [];
const EMPTY_SEARCH: PaletteSearchResponse = { memory: [], observations: [], summaries: [], conversations: [] };
export const PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY = 'overdeck.ui.paletteConversationsNewestFirst';
export const PALETTE_CONVERSATIONS_ORIGIN_KEY = 'overdeck.ui.paletteConversationsOrigin';

/** Footer toggle styling shared by the origin filter and Newest first. */
function footerToggleClass(active: boolean): string {
  return `text-[11px] px-2.5 py-1 rounded-full border whitespace-nowrap transition-colors ${
    active
      ? 'bg-primary/15 border-primary/40 text-primary font-medium'
      : 'bg-card border-border text-muted-foreground hover:text-foreground hover:border-muted-foreground/40'
  }`;
}

// ─── Display helpers ────────────────────────────────────────────────────────────

/** Maps a conversation-hit chip kind (PAN-4358) to today's icon/pill styling. */
function conversationChipMeta(chip: ConversationHitChip): NonNullable<PaletteAction['meta']>[number] {
  if (chip.kind === 'project') return { icon: FolderOpen, text: chip.text, pill: true };
  if (chip.kind === 'issue') return { text: chip.text, pill: true };
  if (chip.kind === 'date') return { icon: Clock, text: chip.text };
  return { text: chip.text };
}

/**
 * Order conversation actions newest first while preserving search rank for
 * timestamp ties (PAN-3704). Tier (title < text < path) sorts first so title
 * matches and prose stay above path/tool-output noise even in newest-first
 * order (PAN-4358 D14).
 */
export function compareConversationActionsNewestFirst(a: PaletteAction, b: PaletteAction): number {
  const tierDiff = (a.tier ?? 0) - (b.tier ?? 0);
  if (tierDiff !== 0) return tierDiff;

  const aTs = a.sortTs ? Date.parse(a.sortTs) : Number.NaN;
  const bTs = b.sortTs ? Date.parse(b.sortTs) : Number.NaN;
  const aValid = !Number.isNaN(aTs);
  const bValid = !Number.isNaN(bTs);

  if (aValid && bValid && aTs !== bTs) return bTs - aTs;
  if (aValid !== bValid) return aValid ? -1 : 1;
  return (a.rank ?? 0) - (b.rank ?? 0);
}

// ─── Result-type scoping (filter chips) ─────────────────────────────────────────

type PaletteScope = 'all' | 'actions' | 'files' | 'commands' | 'issues' | 'workspaces' | 'conversations' | 'memory';

const SCOPE_LABEL: Record<PaletteScope, string> = {
  all: 'All',
  actions: 'Actions',
  files: 'Files',
  commands: 'Commands',
  issues: 'Issues',
  workspaces: 'Workspaces',
  conversations: 'Conversations',
  memory: 'Memory',
};

/** Scopes whose chip is always offered, even with zero results of that type.
 *  Conversation hits only exist after a typed server search, so without this
 *  the chip would be invisible on open (and Ctrl-J's initialScope='conversations'
 *  would have nothing to pin to). */
const PINNED_SCOPES: Exclude<PaletteScope, 'all'>[] = ['conversations'];

/** Map a result group heading to the scope chip it belongs under. */
function groupScope(group: string): Exclude<PaletteScope, 'all'> {
  if (group === 'Files') return 'files'; // PAN-5289: the mounted work dock's files
  if (group === 'Conversations' || group.startsWith('On ')) return 'conversations';
  if (group.startsWith('Commands · ')) return 'commands';
  // PAN-1990: the workspaces-registry rail, distinct from the legacy "Active
  // Workspaces" group (running-agent issue worktrees) below.
  if (group === 'Workspaces') return 'workspaces';
  if (group === 'Issues' || group === 'Active Workspaces' || group === 'Running Agents') return 'issues';
  if (group === 'Memory' || group === 'Memory · Summaries' || group === 'Observations') return 'memory';
  return 'actions';
}

/** Result-type icons are taxonomy, so they stay neutral instead of competing
 * with operational signal colors. */
function accentForGroup(_group: string): { box: string; icon: string } {
  return { box: 'bg-muted', icon: 'text-muted-foreground' };
}

// ─── Server API ───────────────────────────────────────────────────────────────

async function callApi(path: string, method = 'POST'): Promise<void> {
  try {
    await fetch(path, { method });
  } catch {
    console.error(`[command-palette] API call failed: ${method} ${path}`);
  }
}

// PAN-6444: unmounts on close, so cache at module level — reopening is instant, no repeat GET.
let panCommandsPromise: Promise<PanCommandEntry[]> | null = null;
async function fetchPanCommands(): Promise<PanCommandEntry[]> {
  panCommandsPromise ??= fetchPanCommandsNow().catch(() => { panCommandsPromise = null; return []; });
  return panCommandsPromise;
}
async function fetchPanCommandsNow(): Promise<PanCommandEntry[]> {
  const res = await fetch('/api/palette/commands');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json() as { commands?: PanCommandEntry[] };
  return Array.isArray(data.commands) ? data.commands : [];
}

/** PAN-1990: workspace-registry rows for the Workspaces switcher section. */
async function fetchWorkspaceRegistry(): Promise<WorkspaceRegistryRow[]> {
  try {
    const res = await fetch('/api/workspace-registry');
    if (!res.ok) return [];
    const data = await res.json() as { workspaces?: WorkspaceRegistryRow[] };
    return Array.isArray(data.workspaces) ? data.workspaces : [];
  } catch {
    return [];
  }
}

const PALETTE_SEARCH_TIMEOUT_MS = 10_000;
const SEARCH_TIMED_OUT = 'timed out';

/** PAN-5850: the one-line notice shown when the semantic leg did not contribute. */
function semanticNoticeText(status: PaletteSearchResponse['conversationSemantic']): string | null {
  if (status?.state === 'building') return `Keyword and title matches only. Meaning-based search is being prepared (${status.progressPercent}% done).`;
  if (status?.state !== 'dropped') return null;
  return status.reason === 'timed-out'
    ? 'Keyword and title matches only. Meaning-based search took too long and was skipped.'
    : 'Keyword and title matches only. Meaning-based search failed for this query.';
}

async function fetchPaletteSearch(query: string, signal: AbortSignal, newestFirst: boolean, origin: ConversationOriginFilter): Promise<PaletteSearchResponse> {
  // Own controller: a supersede abort (signal) and our timeout must stay distinguishable (PAN-5447).
  const request = new AbortController();
  const onSupersede = () => request.abort();
  signal.addEventListener('abort', onSupersede, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; request.abort(); }, PALETTE_SEARCH_TIMEOUT_MS);
  try {
    const sort = newestFirst ? 'recent' : 'relevance';
    const res = await fetch(`/api/palette/search?q=${encodeURIComponent(query)}&limit=15&sort=${sort}&origin=${origin}`, { signal: request.signal });
    // PAN-3975: non-OK statuses (401 expired session, 500, …) must surface as
    // an error, not collapse into "zero results".
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json() as PaletteSearchResponse;
    return {
      memory: data.memory ?? [],
      observations: data.observations ?? [],
      summaries: data.summaries ?? [],
      conversations: data.conversations ?? [],
      conversationSemantic: data.conversationSemantic,
    };
  } catch (err) {
    if (signal.aborted) return EMPTY_SEARCH;
    if (timedOut) throw new Error(SEARCH_TIMED_OUT);
    throw err;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onSupersede);
  }
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// ─── Highlighted text ─────────────────────────────────────────────────────────
//
// Wraps every case-insensitive occurrence of any query term in `text` with a
// <mark>. Used for label + description on every palette row so the matched
// substring is visually obvious. Memory excerpts keep their server-driven
// FTS5 snippet highlighting (which understands stemming).

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractHighlightTerms(query: string): string[] {
  const matches = query.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const dedup = new Set<string>();
  for (const term of matches) {
    if (term.length === 0) continue;
    dedup.add(term);
  }
  // Match longer terms first so a query like "pan plan" highlights "plan"
  // inside "planning" before "pan" greedily consumes part of "planning".
  return [...dedup].sort((a, b) => b.length - a.length);
}

interface HighlightedProps {
  text: string;
  terms: string[];
}

// Spans (not <mark>) avoid the browser's bright-yellow default style.
// Background-only highlight: the parent's text color carries through, and
// only the backdrop signals "this matched". GitHub-search style — quieter
// than swapping the text color, and the same single rule reads well in
// both light and dark themes.
const HIGHLIGHT_CLASS = 'rounded-sm bg-primary/12 px-px text-inherit';

function Highlighted({ text, terms }: HighlightedProps) {
  if (!text) return null;
  if (terms.length === 0) return <>{text}</>;
  const pattern = new RegExp(`(${terms.map(escapeRegex).join('|')})`, 'gi');
  const parts = text.split(pattern);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <span key={i} className={HIGHLIGHT_CLASS}>{part}</span>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

// ─── Hooks ────────────────────────────────────────────────────────────────────

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const handle = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(handle);
  }, [value, delayMs]);
  return debounced;
}

// ─── Main component ───────────────────────────────────────────────────────────

export function CommandPalette({ isOpen, onClose, onNavigate, onOpenConversationHit, initialScope = 'all', onSelectWorkspace, onNewWorkspace }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const debouncedQuery = useDebouncedValue(query, 120);
  const agents = useDashboardStore((state) => isOpen ? selectAgents(state) : EMPTY_AGENTS) as unknown as Agent[];
  const issues = useDashboardStore((state) => isOpen ? selectIssues(state) : EMPTY_ISSUES) as Issue[];
  const openIssue = useDashboardStore((state) => state.openIssue);

  const [panCommands, setPanCommands] = useState<PanCommandEntry[]>([]);
  const [workspaceRows, setWorkspaceRows] = useState<WorkspaceRegistryRow[]>([]);
  const [searchResults, setSearchResults] = useState<PaletteSearchResponse>(EMPTY_SEARCH);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [isSearchLoading, setIsSearchLoading] = useState(false);
  const [scope, setScope] = useState<PaletteScope>(initialScope);
  const [conversationsNewestFirst, setConversationsNewestFirst] = useState(
    () => localStorage.getItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY) !== 'false',
  );
  const toggleConversationsNewestFirst = useCallback(() => {
    setConversationsNewestFirst((prev) => {
      const next = !prev;
      try { localStorage.setItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY, String(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);
  const [conversationsOrigin, setConversationsOrigin] = useState<ConversationOriginFilter>(() => {
    const stored = localStorage.getItem(PALETTE_CONVERSATIONS_ORIGIN_KEY);
    return stored === 'mine' || stored === 'agents' ? stored : 'all';
  });
  const chooseConversationsOrigin = (next: ConversationOriginFilter) => {
    setConversationsOrigin(next);
    try { localStorage.setItem(PALETTE_CONVERSATIONS_ORIGIN_KEY, next); } catch { /* ignore */ }
  };

  // Reset query when opened. Workspaces are re-fetched every open — most-
  // recent-first ordering depends on lastAccessedAt, which changes often.
  useEffect(() => {
    if (!isOpen) return;
    setQuery('');
    setSearchResults(EMPTY_SEARCH);
    setSearchError(null);
    setScope(initialScope);
    void fetchWorkspaceRegistry().then(setWorkspaceRows);
  }, [isOpen, initialScope]);

  useEffect(() => {
    if (!isOpen || panCommands.length > 0) return;
    void fetchPanCommands().then(setPanCommands);
  }, [isOpen, panCommands.length]);

  // Fan out to the unified search endpoint as the user types.
  useEffect(() => {
    if (!isOpen) return;
    const trimmed = debouncedQuery.trim();
    if (trimmed.length < 2) {
      setSearchResults(EMPTY_SEARCH);
      setSearchError(null);
      setIsSearchLoading(false);
      return;
    }
    const controller = new AbortController();
    setIsSearchLoading(true);
    // A superseded request settles after the next effect has started its own
    // request; letting it write state cleared the loading flag and showed
    // "No results" while the live request was still in flight.
    void fetchPaletteSearch(trimmed, controller.signal, conversationsNewestFirst, conversationsOrigin)
      .then((data) => {
        if (controller.signal.aborted) return;
        setSearchResults(data);
        setSearchError(null);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        // Anything reaching here is a real failure (non-OK status, network
        // error) and must not read as "zero results" (PAN-3975).
        setSearchResults(EMPTY_SEARCH);
        setSearchError(err instanceof Error ? err.message : 'request failed');
      })
      .finally(() => {
        if (!controller.signal.aborted) setIsSearchLoading(false);
      });
    return () => controller.abort();
  }, [isOpen, debouncedQuery, conversationsNewestFirst, conversationsOrigin]);

  // Keyboard: Escape to close
  useEffect(() => {
    if (!isOpen) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [isOpen, onClose]);

  const handleSelect = useCallback((action: PaletteAction) => {
    // keepOpen actions re-list the palette instead of navigating, so closing
    // would defeat them (PAN-3286 FR-13).
    if (action.keepOpen) {
      action.onSelect();
      return;
    }
    onClose();
    // Small delay so modal closes before action side effects
    setTimeout(action.onSelect, 50);
  }, [onClose]);

  // ─── Action builders (stable wrt query — filtered later) ────────────────────

  const staticActions = useMemo<PaletteAction[]>(() => [
    ...(onNewWorkspace ? [{
      id: 'new-workspace',
      label: 'New workspace…',
      description: 'Create a workspace by intent — name, project, target directory',
      icon: FolderOpen,
      group: 'Actions',
      keywords: ['workspace', 'create', 'scratch', 'worktree', 'new'],
      alsoScopes: ['workspaces' as const],
      onSelect: onNewWorkspace,
    }] : []),
    { // PAN-4486: one conversation's model, effort, context, skills and linked issue
      id: 'new-conversation-with-options',
      label: 'New conversation with options…',
      description: 'Pick model, effort, context, skills and a linked issue for one conversation',
      icon: MessageSquarePlus,
      group: 'Actions',
      keywords: ['new', 'conversation', 'chat', 'options', 'model', 'effort', 'skills', 'issue'],
      onSelect: () => openNewConversationDialog(),
    },
    { // PAN-6143: the Loop page
      id: 'open-loop', label: 'Open Work: Loop', icon: Repeat, group: 'Actions',
      description: 'Issues, the Needs-you queue and pull requests across all projects',
      keywords: ['loop', 'queue', 'issues', 'prs', 'pull requests', 'needs you', 'work'],
      onSelect: () => onNavigate('loop'),
    },
    { // PAN-3964: the Flywheel page
      id: 'pan-flywheel', label: 'Open Flywheel', icon: RefreshCw, group: 'Actions',
      description: 'The /pan-flywheel loop: status, controls, and its conversation',
      keywords: ['flywheel', 'loop', 'pan-flywheel', 'pause', 'resume'],
      onSelect: () => onNavigate('flywheel'),
    },
    {
      id: 'start-cloister',
      label: 'Start Cloister',
      description: 'Enable autonomous agent orchestration',
      icon: Play,
      group: 'Orchestration',
      keywords: ['run', 'enable', 'activate'],
      onSelect: () => void callApi('/api/cloister/start'),
    },
    {
      id: 'stop-cloister',
      label: 'Stop Cloister',
      description: 'Disable autonomous agent orchestration',
      icon: Square,
      group: 'Orchestration',
      keywords: ['pause', 'disable', 'halt'],
      onSelect: () => void callApi('/api/cloister/stop'),
    },
    {
      id: 'emergency-stop',
      label: 'Emergency Stop All Agents',
      description: 'Immediately stop all running agents',
      icon: AlertTriangle,
      group: 'Orchestration',
      keywords: ['kill', 'abort', 'stop all', 'halt'],
      destructive: true,
      // Opens the existing confirm (PAN-5342 D-16); there is no /api/agents/emergency-stop route.
      onSelect: () => triggerEmergencyStop(),
    },
    {
      id: 'shutdown',
      label: 'Shut down Overdeck',
      description: 'Let agents finish their current step, then stop everything',
      icon: Power,
      group: 'Orchestration',
      keywords: ['shutdown', 'shut down', 'reboot', 'power off', 'quit'],
      destructive: true,
      onSelect: () => triggerShutdownDialog(),
    },
    {
      id: 'restart-conversations',
      label: 'Restart All Conversations',
      description: 'Re-spawn all active conversations with their stored model',
      icon: RefreshCw,
      group: 'Orchestration',
      keywords: ['restart', 'respawn', 'conversations', 'model', 'refresh'],
      onSelect: () => void callApi('/api/conversations/restart-all'),
    },
    {
      id: 'restart-agents',
      label: 'Restart All Workspace Agents',
      description: 'Stop and re-start all running workspace agents',
      icon: RefreshCw,
      group: 'Orchestration',
      keywords: ['restart', 'respawn', 'agents', 'workspace', 'refresh'],
      onSelect: () => void callApi('/api/agents/restart-all'),
    },
    {
      id: 'open-settings',
      label: 'Open Settings',
      description: 'Configure models, providers, and agent behavior',
      icon: Settings,
      group: 'Navigation',
      keywords: ['preferences', 'config', 'configure'],
      onSelect: () => onNavigate('settings'),
    },
    {
      id: 'open-context',
      label: 'Open Context',
      description: 'Edit layered context and preview harness output',
      icon: FileText,
      group: 'Navigation',
      keywords: ['context', 'claude', 'pi', 'prompt', 'sync'],
      onSelect: () => onNavigate('context'),
    },
    {
      id: 'open-kanban',
      label: 'Open Work: Board',
      description: 'View issues and agent status',
      icon: FolderOpen,
      group: 'Navigation',
      keywords: ['board', 'issues', 'home', 'work'],
      onSelect: () => onNavigate('kanban'),
    },
    {
      id: 'open-terminal',
      label: 'Open Terminal',
      description: 'Access the Overdeck terminal',
      icon: Terminal,
      group: 'Navigation',
      keywords: ['shell', 'console'],
      onSelect: () => onNavigate('command-deck'),
    },
    {
      id: 'open-agents',
      label: 'View Agents',
      description: 'See all running and completed agents',
      icon: Bot,
      group: 'Navigation',
      keywords: ['agents', 'workers'],
      onSelect: () => onNavigate('agents'),
    },
    ...anywherePaletteActions(onNavigate),
  ], [onNavigate, onNewWorkspace]);

  // ─── Dynamic: issues + agents ─────────────────────────────────────────────

  const { issueActions, agentActions } = useMemo(() => {
    const activeAgents = agents.filter((agent) => isAgentRunningStatus(agent.status));
    const activeIssueIds = new Set(activeAgents.map((a) => a.issueId?.toLowerCase()).filter(Boolean));
    const branchByIssueId = new Map(
      activeAgents
        .filter((agent) => agent.issueId && agent.git?.branch)
        .map((agent) => [agent.issueId!.toLowerCase(), agent.git!.branch]),
    );

    const issueActs: PaletteAction[] = issues.map((issue) => {
      const issueKey = issue.identifier.toLowerCase();
      const branch = branchByIssueId.get(issueKey);
      const active = activeIssueIds.has(issueKey);
      return {
        id: `issue-${issue.identifier}`,
        label: issue.identifier,
        description: branch ? `${issue.title} · ${branch}` : issue.title,
        icon: FolderOpen,
        group: active ? 'Active Workspaces' : 'Issues',
        keywords: [issue.id, issue.identifier, issue.title, branch ?? '', issue.workspacePath ?? ''].filter(Boolean),
        onSelect: () => {
          openIssue(issue.identifier);
        },
      };
    });

    const agentActs: PaletteAction[] = activeAgents.map((agent) => ({
      id: `agent-${agent.id}`,
      label: agent.issueId ?? agent.id,
      description: agent.issueId ? `Working on ${agent.issueId}` : agent.status,
      icon: User,
      group: 'Running Agents',
      keywords: [agent.id, agent.issueId ?? '', agent.git?.branch ?? '', agent.status],
      onSelect: () => {
        if (agent.issueId) openIssue(agent.issueId);
        else onNavigate('agents');
      },
    }));

    return { issueActions: issueActs, agentActions: agentActs };
  }, [agents, issues, openIssue, onNavigate]);

  // ─── Dynamic: workspaces (PAN-1990) ─────────────────────────────────────────
  // Favorites first, then most-recent-first (same ordering as the Sidebar rail).
  // PAN-5233: only operator-made or favorited rows are listed — rows the
  // pipeline, Session Vault or an agent created stay out of Cmd-K entirely.

  const visibleWorkspaceRows = useMemo(
    () => sortWorkspaces(workspaceRows.filter(isUserFacingWorkspace)),
    [workspaceRows],
  );

  // PAN-3331 FR-8: start the most recently used workspace's run command without
  // leaving the keyboard. Derived from ALL non-archived rows by lastAccessedAt,
  // NOT from the visible list — that one sorts favorites first and hides
  // collapsed issue worktrees, so an older favorite could win over the
  // workspace the operator actually just used, and the action would vanish
  // whenever every row was a collapsed worktree.
  const runTargetWorkspace = useMemo(() => {
    let newest: WorkspaceRegistryRow | null = null;
    for (const ws of workspaceRows) {
      if (ws.isArchived) continue;
      if (!newest || (ws.lastAccessedAt ?? 0) > (newest.lastAccessedAt ?? 0)) newest = ws;
    }
    return newest;
  }, [workspaceRows]);

  const runWorkspaceCommand = useCallback(async (workspaceId: string) => {
    try {
      const res = await fetch(`/api/workspace-registry/${workspaceId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const body = await res.json().catch(() => ({})) as { sessionName?: string; error?: string };
      if (body.sessionName) rememberRunSession(workspaceId, body.sessionName);
      // 409 means one was already live — that is a success for "show me the run".
      else if (!res.ok) toast.error(body.error ?? 'Could not start the run command');
    } catch (error) {
      // A transport failure must surface, not become an unhandled rejection.
      toast.error(error instanceof Error ? error.message : 'Could not reach the dashboard API');
    }
    onSelectWorkspace?.(workspaceId);
  }, [onSelectWorkspace]);

  const workspaceActions = useMemo<PaletteAction[]>(() => {
    const actions: PaletteAction[] = visibleWorkspaceRows.map((ws) => {
      // Every main checkout is named "main"; list it under its project.
      const projectName = ws.projectName ?? ws.projectId;
      const isMain = ws.kind === 'main';
      return {
        id: `workspace-${ws.id}`,
        label: ws.title ?? (isMain && ws.name === 'main' ? projectName : ws.name),
        description: ws.issueId ?? (isMain ? 'main checkout' : ws.kind),
        icon: Clock,
        group: 'Workspaces',
        keywords: [ws.name, ws.issueId ?? '', ws.title ?? '', ws.kind, projectName],
        onSelect: () => {
          void fetch(`/api/workspace-registry/${ws.id}/activate`, { method: 'POST' });
          onSelectWorkspace?.(ws.id);
        },
      };
    });

    // PAN-3331 D-10 — ONE visible row. The group is what maps a row to a scope
    // chip, so the action normally lives under Actions and moves to Workspaces
    // only while that scope is the filter. Emitting both unconditionally put two
    // identical rows in the default `all` view.
    if (runTargetWorkspace) {
      const runLabel = runTargetWorkspace.title ?? runTargetWorkspace.name;
      const group = scope === 'workspaces' ? 'Workspaces' : 'Actions';
      actions.push({
        id: `run-workspace-command-${group.toLowerCase()}`,
        label: 'Run workspace command',
        description: `Start the run command for ${runLabel}`,
        icon: Play,
        group,
        keywords: ['run', 'start', 'dev server', 'command', runTargetWorkspace.name],
        onSelect: () => void runWorkspaceCommand(runTargetWorkspace.id),
      });
    }

    return actions;
  }, [visibleWorkspaceRows, onSelectWorkspace, runTargetWorkspace, runWorkspaceCommand, scope]);

  // ─── Dynamic: pan commands ────────────────────────────────────────────────

  const commandActions = useMemo<PaletteAction[]>(() => panCommands.map((cmd, index) => ({
    id: `cmd-${index}-${cmd.name}`,
    label: cmd.name,
    description: cmd.description,
    icon: ChevronRight,
    group: `Commands · ${cmd.group}`,
    // `pan` is canonical; `overdeck`/`ovr` are brand aliases so typing either surfaces the catalog.
    keywords: ['pan', 'overdeck', 'ovr', cmd.group, ...(cmd.keywords ?? [])],
    onSelect: () => {
      void copyToClipboard(cmd.name).then((ok) => {
        if (ok) toast.success(`Copied: ${cmd.name}`);
        else toast.error('Clipboard unavailable — copy manually');
      });
    },
  })), [panCommands]);

  // ─── Dynamic: conversations + memory + observations + summaries ────────────

  const memoryActions = useMemo<PaletteAction[]>(() => {
    const out: PaletteAction[] = [];
    const push = (hits: PaletteSearchHit[], group: string, icon: React.ElementType) => {
      for (const hit of hits) {
        const label = hit.displayContent || hit.docType || hit.id;
        const issueOrProject = hit.issueId || hit.projectId || '';
        const when = hit.timestamp ? hit.timestamp.slice(0, 16).replace('T', ' ') : '';
        const meta = [issueOrProject, when].filter(Boolean).join(' · ');
        out.push({
          id: `mem-${hit.kind}-${hit.id}`,
          label: label.length > 80 ? `${label.slice(0, 77)}…` : label,
          description: meta,
          icon,
          group,
          rank: hit.rank,
          excerptSegments: hit.excerptSegments,
          keywords: [hit.kind, hit.docType, hit.projectId, hit.issueId, ...hit.tags],
          onSelect: () => {
            if (hit.issueId && /^[A-Z]+-\d+$/i.test(hit.issueId)) {
              openIssue(hit.issueId);
            } else {
              toast.message(label, { description: hit.excerpt || meta || undefined });
            }
          },
        });
      }
    };
    push(searchResults.observations, 'Observations', Eye);
    for (const hit of searchResults.conversations) {
      const described = describeConversationHit(hit);
      const metaChips: PaletteAction['meta'] = described.chips.map((chip) => conversationChipMeta(chip));
      out.push({
        id: `conv-${hit.sessionId}-${hit.byteOffset ?? 'title'}`,
        label: described.label,
        meta: metaChips,
        icon: described.subagentId ? MessagesSquare : MessageCircle,
        group: 'Conversations',
        rank: hit.rank,
        sortTs: hit.lastMatchAt ?? hit.ts,
        tier: described.tier,
        excerptSegments: hit.excerptSegments.map((seg) => ({
          kind: seg.match ? 'match' : 'text',
          value: seg.text,
        })),
        keywords: ['conversation', hit.sessionId, hit.conversationId, hit.projectId, hit.role, hit.title ?? ''],
        onSelect: () => {
          if (onOpenConversationHit) {
            void onOpenConversationHit(described.openRequest);
            return;
          }
          toast.message(described.label, { description: hit.excerpt || described.sourceLabel || undefined });
        },
      });
    }
    push(searchResults.memory, 'Memory', Brain);
    push(searchResults.summaries, 'Memory · Summaries', Sparkles);
    return out;
  }, [searchResults, openIssue, onOpenConversationHit]);

  // ─── Filter + group ───────────────────────────────────────────────────────

  const fleetActions = useFleetSearchActions(isOpen, debouncedQuery, conversationsOrigin); // PAN-4651: hits from linked machines, "On <label>"
  const fileActions = useFileProviderActions(isOpen, debouncedQuery); // PAN-5289: files of the mounted work dock's root
  const browserActions = useBrowserPaletteActions(onNavigate);
  const moduleActions = useModulePaletteActions(onNavigate); // PAN-6264 D-14
  const allActions = useMemo<PaletteAction[]>(() => [
    ...browserActions,
    ...moduleActions,
    ...staticActions,
    ...commandActions,
    ...workspaceActions,
    ...issueActions, gatherPrsAction(query, issues, setQuery), ...agentActions,
    ...memoryActions,
    ...fleetActions,
    ...fileActions,
  ], [browserActions, moduleActions, staticActions, commandActions, workspaceActions, issueActions, agentActions, memoryActions, fleetActions, fileActions, query, issues]);

  const filtered = useMemo(() => {
    const trimmed = query.trim();
    if (trimmed.length === 0) {
      // Default view: only show built-in actions + issues + agents. Don't
      // dump the entire pan command catalog or empty memory section.
      return allActions.filter((a) => !a.group.startsWith('Commands · '));
    }
    const q = trimmed.toLowerCase();
    return allActions.filter((action) => {
      // Server-side search results are pre-matched against the query, so
      // include them unconditionally (sort handles ranking).
      if (action.group === 'Files' || action.group === 'Conversations' || action.group === 'Memory' || action.group === 'Observations' || action.group === 'Memory · Summaries') {
        return true;
      }
      return (
        action.label.toLowerCase().includes(q) ||
        (action.description?.toLowerCase().includes(q) ?? false) ||
        (action.keywords?.some((k) => k.toLowerCase().includes(q)) ?? false)
      );
    });
  }, [query, allActions]);

  // Terms used to highlight every matched substring in label + description.
  const highlightTerms = useMemo(() => extractHighlightTerms(query), [query]);

  // Display group ordering: Actions/Orchestration/Navigation first, then
  // Active Workspaces, Issues, Running Agents, Commands, Memory/Observations.
  const groupOrder = useMemo(() => {
    const seen = new Set(filtered.map((a) => a.group));
    const ordered: string[] = [];
    const preferred = ['Files', 'Actions', 'Orchestration', 'Navigation', ANYWHERE_PALETTE_GROUP, 'Workspaces', 'Active Workspaces', 'Issues', 'Running Agents'];
    for (const g of preferred) if (seen.has(g)) { ordered.push(g); seen.delete(g); }
    const commandGroups = [...seen].filter((g) => g.startsWith('Commands · ')).sort();
    for (const g of commandGroups) { ordered.push(g); seen.delete(g); }
    for (const g of ['Observations', 'Conversations', 'Memory', 'Memory · Summaries']) if (seen.has(g)) { ordered.push(g); seen.delete(g); }
    ordered.push(...seen);
    return ordered;
  }, [filtered]);

  // Scope chips reflect the result types actually present (plus All). Only shown
  // when there's more than one type to choose between.
  const availableScopes = useMemo<PaletteScope[]>(() => {
    const present = new Set<PaletteScope>();
    for (const g of groupOrder) present.add(groupScope(g));
    // An action may answer to a chip its group does not imply, so the chip has
    // to be offered even when nothing else of that type is listed.
    for (const action of filtered) for (const s of action.alsoScopes ?? []) present.add(s);
    for (const s of PINNED_SCOPES) present.add(s);
    const ordered = (['actions', 'files', 'commands', 'workspaces', 'issues', 'conversations', 'memory'] as const).filter((s) => present.has(s));
    return ordered.length > 1 || PINNED_SCOPES.some((s) => present.has(s)) ? ['all', ...ordered] : [];
  }, [groupOrder, filtered]);

  // If the active scope drops out of the results (e.g. the query changed), reset.
  useEffect(() => {
    if (scope !== 'all' && !availableScopes.includes(scope)) setScope('all');
  }, [scope, availableScopes]);

  /** True when this action belongs under the active chip. */
  const inScope = useCallback(
    (action: PaletteAction) =>
      scope === 'all' || groupScope(action.group) === scope || (action.alsoScopes?.includes(scope) ?? false),
    [scope],
  );

  const visibleGroups = useMemo(
    () => (scope === 'all'
      ? groupOrder
      : groupOrder.filter((g) => filtered.some((a) => a.group === g && inScope(a)))),
    [groupOrder, filtered, scope, inScope],
  );
  const searchTimedOut = searchError === SEARCH_TIMED_OUT && query.trim().length >= 2;

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh] px-4"
      onClick={onClose}
    >
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" />

      {/* Palette */}
      <div
        className="relative w-full max-w-xl bg-card border border-border rounded-xl shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <Command shouldFilter={false} className="[&_[cmdk-input-wrapper]]:border-b [&_[cmdk-input-wrapper]]:border-border">
          {/* Search input */}
          <div className="flex items-center gap-3 px-4 py-3 border-b border-border">
            <Zap className="w-4 h-4 text-primary shrink-0" />
            <Command.Input
              value={query}
              onValueChange={setQuery}
              placeholder="Search commands, issues, conversations, memory…"
              className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none"
              autoFocus
            />
            {isSearchLoading && (
              <span className="text-[10px] text-muted-foreground flex items-center gap-1 shrink-0">
                <Loader2 className="w-3 h-3 animate-spin" />
                searching…
              </span>
            )}
            <kbd className="text-[10px] text-muted-foreground bg-card px-1.5 py-0.5 rounded border border-border">ESC</kbd>
          </div>

          {/* Scope filter chips — only when there's more than one result type */}
          {availableScopes.length > 0 && (
            <div className="flex items-center gap-1.5 px-3 py-2 border-b border-border overflow-x-auto">
              {availableScopes.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setScope(s)}
                  // cmdk's Command root swallows Enter (to select the highlighted
                  // result row) before the browser's default button-activation
                  // fires, so a focused chip needs its own stop to be keyboard-activatable.
                  onKeyDown={(e) => { if (e.key === 'Enter') e.stopPropagation(); }}
                  className={`text-[11px] px-2.5 py-1 rounded-full border whitespace-nowrap transition-colors ${
                    scope === s
                      ? 'bg-primary/15 border-primary/40 text-primary font-medium'
                      : 'bg-card border-border text-muted-foreground hover:text-foreground hover:border-muted-foreground/40'
                  }`}
                >
                  {SCOPE_LABEL[s]}
                </button>
              ))}
            </div>
          )}

          {/* Results */}
          <Command.List className="max-h-[480px] overflow-y-auto py-2">
            {isSearchLoading && query.trim().length >= 2 && (
              <div className="flex items-center gap-2 px-4 py-2 text-xs text-muted-foreground">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                {scope === 'conversations' ? 'Searching conversations…' : 'Searching conversations & memory…'}
              </div>
            )}
            {!isSearchLoading && searchTimedOut && (
              <div className="flex items-center gap-2 px-4 py-2 text-xs text-muted-foreground">
                Search timed out after 10 s. Try again.
              </div>
            )}
            {!isSearchLoading && query.trim().length >= 2 && (scope === 'all' || scope === 'conversations')
              && semanticNoticeText(searchResults.conversationSemantic) && (
              <div role="status" data-testid="palette-semantic-notice" className="text-xs text-muted-foreground px-4 py-2">
                {semanticNoticeText(searchResults.conversationSemantic)}
              </div>
            )}
            {visibleGroups.length === 0 ? (
              (isSearchLoading && query.trim().length >= 2) || searchTimedOut ? null : (
                <Command.Empty className="py-6 text-center text-sm text-muted-foreground">
                  {query.trim().length === 0
                    ? (scope === 'conversations' ? 'Type to search conversations…' : 'Start typing…')
                    : searchError && query.trim().length >= 2
                      ? `Search unavailable (${searchError}): sign in again / try again`
                      : `No results for "${query}"`}
                </Command.Empty>
              )
            ) : (
              visibleGroups.map((group) => (
                <Command.Group
                  key={group}
                  heading={group}
                  className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[10px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-wider [&_[cmdk-group-heading]]:text-muted-foreground"
                >
                  {filtered
                    .filter((a) => a.group === group && inScope(a))
                    .sort(group === 'Conversations' && conversationsNewestFirst
                      ? compareConversationActionsNewestFirst
                      : (a, b) => (a.rank ?? 0) - (b.rank ?? 0))
                    .map((action) => {
                      const accent = accentForGroup(action.group);
                      return (
                      <Command.Item
                        key={action.id}
                        value={action.id}
                        onSelect={() => handleSelect(action)}
                        className="flex items-start gap-3 px-3 py-2.5 mx-1 rounded-lg cursor-pointer data-[selected=true]:bg-popover transition-colors group"
                      >
                        <div className={`size-8 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${
                          action.destructive ? 'bg-destructive/10 text-destructive' : `${accent.box} ${accent.icon}`
                        }`}>
                          <action.icon className="w-4 h-4" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className={`text-sm font-medium truncate ${
                            action.destructive ? 'text-destructive' : 'text-foreground'
                          }`}>
                            <Highlighted text={action.label} terms={highlightTerms} />
                          </p>
                          {action.meta && action.meta.length > 0 ? (
                            <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                              {action.meta.map((m, i) => (
                                <span
                                  key={i}
                                  className={`inline-flex items-center gap-1 text-[11px] ${
                                    m.pill
                                      ? 'px-1.5 py-0.5 rounded-md bg-muted text-foreground/75 font-medium'
                                      : 'text-muted-foreground'
                                  }`}
                                >
                                  {m.icon && <m.icon className="w-3 h-3 opacity-60" />}
                                  {m.text}
                                </span>
                              ))}
                            </div>
                          ) : action.description ? (
                            <p className="text-xs text-muted-foreground truncate">
                              <Highlighted text={action.description} terms={highlightTerms} />
                            </p>
                          ) : null}
                          {action.excerptSegments && action.excerptSegments.length > 0 && (
                            <p className="text-[11px] text-muted-foreground mt-1 line-clamp-2 leading-snug">
                              {action.excerptSegments.map((seg, i) =>
                                seg.kind === 'match' ? (
                                  <span key={i} className={HIGHLIGHT_CLASS}>{seg.value}</span>
                                ) : (
                                  <span key={i}>{seg.value}</span>
                                ),
                              )}
                            </p>
                          )}
                        </div>
                      </Command.Item>
                      );
                    })}
                </Command.Group>
              ))
            )}
          </Command.List>

          {/* Footer */}
          <div className="flex items-center gap-4 px-4 py-2 border-t border-border bg-card">
            <span className="text-[10px] text-muted-foreground flex items-center gap-1">
              <kbd className="px-1 py-0.5 bg-card border border-border rounded text-[9px]">↑↓</kbd>
              navigate
            </span>
            <span className="text-[10px] text-muted-foreground flex items-center gap-1">
              <kbd className="px-1 py-0.5 bg-card border border-border rounded text-[9px]">↵</kbd>
              select
            </span>
            <span className="text-[10px] text-muted-foreground flex items-center gap-1">
              <kbd className="px-1.5 py-0.5 bg-card border border-border rounded text-[9px]">Esc</kbd>
              close
            </span>
            <div role="group" aria-label="Who started the conversation" className="ml-auto flex items-center gap-1">
              {CONVERSATION_ORIGIN_FILTERS.map((filter) => (
                <button key={filter} type="button" aria-label={`Show ${CONVERSATION_ORIGIN_FILTER_LABELS[filter].toLowerCase()}`} aria-pressed={conversationsOrigin === filter} onClick={() => chooseConversationsOrigin(filter)} className={footerToggleClass(conversationsOrigin === filter)}>
                  {CONVERSATION_ORIGIN_FILTER_LABELS[filter]}
                </button>
              ))}
            </div>
            <button type="button" aria-pressed={conversationsNewestFirst} onClick={toggleConversationsNewestFirst} className={footerToggleClass(conversationsNewestFirst)}>
              Newest first
            </button>
          </div>
        </Command>
      </div>
    </div>
  );
}
