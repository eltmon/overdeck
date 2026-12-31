/**
 * One list for Ctrl+K and /. Ctrl+J opens Conversations. The eager frame
 * owns the input while these providers load. Search across providers in All
 * or narrow to a scope for filters, sorting and the full list.
 */
import { currentPlatform } from '../lib/shortcuts/keys';
import styles from './CommandPalette.module.css';
import { useRecentConversations } from './palette/recentConversations';
import { useEffect, useLayoutEffect, useRef, useMemo, useState, useCallback } from 'react';
import { Command, useCommandState } from 'cmdk';
import { useWordsOf } from './issue-times/useWordsOf';
import { usePaletteIssues, SearchIssueLink, SearchIssueMeta, SearchTrackerLink } from './search/SearchResults';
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
  Bot,
  RefreshCw,
  ChevronRight,
  Brain,
  Sparkles,
  Eye,
  CornerDownLeft,
  CircleCheck,
  CircleDot,
  MessageCircle,
  MessagesSquare,
  MessageSquarePlus,
  Clock,
  Power,
  House,
  GitMerge,
} from 'lucide-react';
import { triggerEmergencyStop } from './EmergencyStopOverlay';
import { triggerShutdownDialog } from './ShutdownDialog';
import { openNewConversationDialog } from './newConversation/newConversationDialogStore';
import { useFleetSearchActions } from './palette-fleet-hits';
import { useFileProviderActions } from './palette/fileProvider';
import { gatherPrsAction } from './palette/gatherPrsAction';
import { wordStartGroupsFirst, wordStartsFirst } from './palette/wordStart';
import { anywherePaletteActions, ANYWHERE_PALETTE_GROUP } from './palette-anywhere-actions';
import { useModulePaletteActions } from './palette-module-actions';
import { useBrowserPaletteActions } from './palette-browser-actions';
import { useOpenIssueFolder } from './issue-link/useOpenIssueFolder';
import { rememberRunSession } from './workspace/WorkspaceActionBand';
import { isAgentRunningStatus, isClosedIssue } from '../lib/pipeline-state';
import { useDashboardStore, selectAgents, selectIssues } from '../lib/store';
import {
  isUserFacingWorkspace,
  sortWorkspaces,
  type WorkspaceRegistryRow,
} from './frame/workspaceRows';
import type { Issue, Agent } from '../types';
import {
  conversationToolName,
  describeConversationHit,
  formatHitDate,
  type ConversationOriginFilter,
  type ConversationPaletteOpenRequest,
  type PaletteConversationHit,
} from './palette-conversation-hits';
import { PaletteSemanticNotice, type PaletteSemanticStatus } from './PaletteSemanticNotice';
import { NoTickets, TicketsBeingRead } from './tickets-being-read/TicketsBeingRead';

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
  /** The issue that `onSelect` opens: the label is a link to it (PAN-8072). */
  issueId?: string;
  destructive?: boolean;
  issue?: Issue;
  branch?: string;
  // Optional rich excerpt rendering (memory/observation results).
  excerptSegments?: ExcerptSegment[];
  meta?: string[];
  // Sort hint within group: lower = earlier.
  rank?: number;
  sortTs?: string | null;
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

export interface CommandPaletteProps {
  isOpen: boolean;
  query: string;
  onQueryChange: (query: string) => void;
  onSearchingChange: (searching: boolean) => void;
  selectRow: (id: string) => void;
  onClose: () => void;
  onNavigate: (tab: string, issueId?: string) => void;
  onOpenConversationHit?: (hit: ConversationPaletteOpenRequest) => void | Promise<void>;
  /** PAN-2908 C-CONVO: preset scope on open (⌘J jumps to conversations). */
  initialScope?: PaletteScope;
  projectPrefix?: string | null;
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
  conversationsTotal?: number;
  conversationsHasMore?: boolean;
  conversationsTotalCapped?: boolean;
  /** PAN-5850: whether meaning-based conversation search ran for this query. */
  conversationSemantic?: PaletteSemanticStatus;
  /** PAN-2649: names each harness that is not fully searched, with the reason. */
  conversationCoverage?: { text: string };
}

const EMPTY_AGENTS: Agent[] = [];
const EMPTY_ISSUES: Issue[] = [];
const EMPTY_SEARCH: PaletteSearchResponse = { memory: [], observations: [], summaries: [], conversations: [] };
export const PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY = 'overdeck.ui.paletteConversationsNewestFirst';
export const PALETTE_CONVERSATIONS_ORIGIN_KEY = 'overdeck.ui.paletteConversationsOrigin';

type ConversationSort = 'match' | 'recent' | 'name';
const FIRST_PAGE = 15;
const MAX_HITS = 50;
const START_ACTIONS = ['new-conversation-with-options', 'new-issue', 'new-workspace'];

function compareRecentConversations(a: PaletteAction, b: PaletteAction): number {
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

const MAIN_SCOPES: PaletteScope[] = ['all', 'conversations', 'issues', 'actions'];
const MORE_SCOPES: PaletteScope[] = ['workspaces', 'files', 'commands', 'memory'];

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

async function fetchPaletteSearch(query: string, signal: AbortSignal, newestFirst: boolean, origin: ConversationOriginFilter, limit: number): Promise<PaletteSearchResponse> {
  // Own controller: a supersede abort (signal) and our timeout must stay distinguishable (PAN-5447).
  const request = new AbortController();
  const onSupersede = () => request.abort();
  signal.addEventListener('abort', onSupersede, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; request.abort(); }, PALETTE_SEARCH_TIMEOUT_MS);
  try {
    const sort = newestFirst ? 'recent' : 'relevance';
    const res = await fetch(`/api/palette/search?q=${encodeURIComponent(query)}&limit=${limit}&sort=${sort}&origin=${origin}`, { signal: request.signal });
    // PAN-3975: non-OK statuses (401 expired session, 500, …) must surface as
    // an error, not collapse into "zero results".
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json() as PaletteSearchResponse;
    return {
      ...data,
      memory: data.memory ?? [],
      observations: data.observations ?? [],
      summaries: data.summaries ?? [],
      conversations: data.conversations ?? [],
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

const HIGHLIGHT_CLASS = 'match-mark';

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

function ActionLabel({ action, terms, onSelect }: { action: PaletteAction; terms: string[]; onSelect: (action: PaletteAction) => void }) {
  const label = <Highlighted text={action.label} terms={terms} />;
  return action.issueId ? <SearchIssueLink issueId={action.issueId} onOpen={() => onSelect(action)}>{label}</SearchIssueLink> : label;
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

export function CommandPalette({ isOpen, query, onQueryChange, onSearchingChange, selectRow, onClose, onNavigate, onOpenConversationHit, initialScope = 'all', projectPrefix, onSelectWorkspace, onNewWorkspace }: CommandPaletteProps) {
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
  const [sort, setSort] = useState<ConversationSort>(() => {
    const saved = localStorage.getItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY);
    return saved === 'true' ? 'recent' : saved === 'name' ? 'name' : 'match';
  });
  const [moreRequests, setMoreRequests] = useState(0);
  const [pageSize, setPageSize] = useState(50);
  const chooseSort = (next: ConversationSort) => {
    setMoreRequests(0);
    setSort(next);
    try { localStorage.setItem(PALETTE_CONVERSATIONS_NEWEST_FIRST_KEY, next === 'name' ? next : String(next === 'recent')); } catch { /* ignore */ }
  };
  const [conversationsOrigin, setConversationsOrigin] = useState<ConversationOriginFilter>(() => {
    const stored = localStorage.getItem(PALETTE_CONVERSATIONS_ORIGIN_KEY);
    return stored === 'mine' || stored === 'agents' ? stored : 'all';
  });
  const chooseConversationsOrigin = (next: ConversationOriginFilter) => {
    setMoreRequests(0);
    setConversationsOrigin(next);
    try { localStorage.setItem(PALETTE_CONVERSATIONS_ORIGIN_KEY, next); } catch { /* ignore */ }
  };

  // Workspaces are re-fetched every open — most-recent-first ordering depends
  // on lastAccessedAt, which changes often.
  useEffect(() => {
    if (!isOpen) return;
    setScope(initialScope);
    void fetchWorkspaceRegistry().then(setWorkspaceRows);
  }, [isOpen, initialScope]);

  useEffect(() => {
    if (!isOpen || panCommands.length > 0) return;
    void fetchPanCommands().then(setPanCommands);
  }, [isOpen, panCommands.length]);

  useEffect(() => onSearchingChange(isSearchLoading), [isSearchLoading, onSearchingChange]);

  const empty = !query.trim();
  const recent = useRecentConversations(empty && (scope === 'all' || scope === 'conversations'), conversationsOrigin, onOpenConversationHit);
  const searchScope = scope === 'all' || scope === 'conversations' || scope === 'memory';
  const ready = searchScope && query === debouncedQuery && query.trim().length >= 2;
  useEffect(() => { setMoreRequests(0); }, [query]);
  useEffect(() => { setPageSize(50); }, [scope, query]);

  // Name needs the whole sortable set before slicing the first page.
  // Expanding that page is local and must not start another request.
  const fetchMore = sort === 'name' ? 0 : moreRequests;
  const expanded = moreRequests > 0 && !isSearchLoading && !searchError;
  // Fan out to the unified search endpoint as the user types.
  useEffect(() => {
    if (!isOpen) return;
    const trimmed = debouncedQuery.trim();
    if (!ready) {
      setSearchResults(EMPTY_SEARCH);
      setSearchError(null);
      setIsSearchLoading(false);
      return;
    }
    const controller = new AbortController();
    setIsSearchLoading(true);
    setSearchError(null);
    if (!fetchMore) setSearchResults(EMPTY_SEARCH);
    // A superseded request settles after the next effect has started its own
    // request; letting it write state cleared the loading flag and showed
    // "No results" while the live request was still in flight.
    void fetchPaletteSearch(trimmed, controller.signal, sort === 'recent', conversationsOrigin, fetchMore || sort === 'name' ? MAX_HITS : FIRST_PAGE)
      .then((data) => {
        if (controller.signal.aborted) return;
        setSearchResults(data);
        setSearchError(null);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        // Anything reaching here is a real failure (non-OK status, network
        // error) and must not read as "zero results" (PAN-3975).
        if (!fetchMore) setSearchResults(EMPTY_SEARCH);
        setSearchError(err instanceof Error ? err.message : 'request failed');
      })
      .finally(() => {
        if (!controller.signal.aborted) setIsSearchLoading(false);
      });
    return () => controller.abort();
  }, [isOpen, ready, debouncedQuery, sort, conversationsOrigin, fetchMore]);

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
      label: 'New conversation…',
      description: 'Pick model, effort, context, skills and a linked issue for one conversation',
      icon: MessageSquarePlus,
      group: 'Actions',
      keywords: ['new conversation with options', 'new', 'conversation', 'chat', 'options', 'model', 'effort', 'skills', 'issue'],
      onSelect: () => openNewConversationDialog(),
    },
    { // PAN-8037: Home answers what the page Loop answered
      id: 'open-home', label: 'Open Home', icon: House, group: 'Actions',
      description: 'What needs you, what you can start and what is finished',
      keywords: ['home', 'loop', 'queue', 'needs you', 'questions', 'start'],
      onSelect: () => onNavigate('home'),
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
      keywords: ['board', 'issues', 'work'],
      onSelect: () => onNavigate('kanban'),
    },
    {
      id: 'open-merge', label: 'Open Work: Merge', icon: GitMerge, group: 'Navigation',
      description: 'Every open pull request, what is ready to merge and the merge train',
      keywords: ['merge', 'pull requests', 'prs', 'ready to merge', 'work'],
      onSelect: () => onNavigate('awaiting-merge'),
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

  const activeAgents = agents.filter(agent => isAgentRunningStatus(agent.status));
  const branches = new Map<string, string>();
  const activeIssueIds = new Set<string>();
  for (const agent of activeAgents) {
    if (!agent.issueId) continue;
    const id = agent.issueId.toLowerCase();
    activeIssueIds.add(id);
    if (agent.git?.branch) branches.set(id, agent.git.branch);
  }
  const showIssues = scope === 'issues' || (scope === 'all' && query.trim().length > 0);
  const issueSearch = usePaletteIssues(query, isOpen && showIssues, scope === 'issues', issues, branches, projectPrefix);
  const wordsOf = useWordsOf();
  const issueActions: PaletteAction[] = showIssues ? issueSearch.results.map(({ issue, score, matchType }) => ({
    id: `issue-${issue.identifier}`,
    label: issue.title,
    issue,
    branch: branches.get(issue.identifier.toLowerCase()),
    description: matchType === 'description' ? 'Matched in description' : undefined,
    icon: isClosedIssue(issue) ? CircleCheck : CircleDot,
    rank: -score,
    group: activeIssueIds.has(issue.identifier.toLowerCase()) ? 'Active Workspaces' : 'Issues',
    issueId: issue.identifier,
    onSelect: () => openIssue(issue.identifier),
  })) : [];
  const agentActions: PaletteAction[] = activeAgents.map(agent => ({
    id: `agent-${agent.id}`,
    label: agent.issueId ?? agent.id,
    description: agent.issueId ? `Working on ${agent.issueId}` : agent.status,
    icon: User,
    group: 'Running Agents',
    keywords: [agent.id, agent.issueId ?? '', agent.git?.branch ?? '', agent.status],
    issueId: agent.issueId,
    onSelect: () => {
      if (agent.issueId) openIssue(agent.issueId);
      else onNavigate('agents');
    },
  }));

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

  const openRunFolder = useOpenIssueFolder(runTargetWorkspace?.issueId ?? null);
  const runWorkspaceCommand = useCallback(async ({ id: workspaceId, issueId }: WorkspaceRegistryRow) => {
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
    // The tab Folder shows the terminal of the run (PAN-8030).
    if (issueId) openRunFolder();
    else onSelectWorkspace?.(workspaceId);
  }, [onSelectWorkspace, openRunFolder]);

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
      const runLabel = runTargetWorkspace.name;
      const group = scope === 'workspaces' ? 'Workspaces' : 'Actions';
      actions.push({
        id: `run-workspace-command-${group.toLowerCase()}`,
        label: 'Run workspace command',
        description: `Start the run command for ${runLabel}`,
        icon: Play,
        group,
        keywords: ['run', 'start', 'dev server', 'command', runTargetWorkspace.name],
        onSelect: () => void runWorkspaceCommand(runTargetWorkspace),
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
      const meta = described.chips
        .filter(chip => chip.kind !== 'date' && chip.kind !== 'role' && (chip.kind !== 'source' || !chip.text.startsWith('Conversation ')))
        .map(chip => chip.text);
      const tool = conversationToolName(hit.harness);
      if (tool && !described.openRequest.unregisteredSession) meta.push(tool);
      if (hit.model) meta.push(hit.model);
      out.push({
        id: `conv-${hit.sessionId}-${hit.byteOffset ?? 'title'}`,
        label: described.label,
        meta,
        icon: described.subagentId ? MessagesSquare : MessageCircle,
        group: 'Conversations',
        rank: hit.rank,
        sortTs: hit.lastMatchAt ?? hit.ts,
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

  const fleetActions = useFleetSearchActions(isOpen && ready, debouncedQuery, conversationsOrigin); // PAN-4651: hits from linked machines, "On <label>"
  const fileActions = useFileProviderActions(isOpen && (scope === 'all' || scope === 'files'), debouncedQuery); // PAN-5289: files of the mounted work dock's root
  const browserActions = useBrowserPaletteActions(onNavigate);
  const moduleActions = useModulePaletteActions(onNavigate); // PAN-6264 D-14
  const allActions = useMemo<PaletteAction[]>(() => [
    ...browserActions,
    ...moduleActions,
    ...staticActions,
    ...commandActions,
    ...workspaceActions,
    ...issueActions, gatherPrsAction(query, issues, onQueryChange), ...agentActions,
    ...memoryActions,
    ...fleetActions,
    ...fileActions,
  ], [browserActions, moduleActions, staticActions, commandActions, workspaceActions, issueActions, agentActions, memoryActions, fleetActions, fileActions, query, onQueryChange, issues]);

  const text = query.trim().toLowerCase();
  const highlightTerms = extractHighlightTerms(query);
  const start = empty && scope === 'all';
  const groups = new Map<string, PaletteAction[]>();
  const matches = allActions.filter(action => {
    const place = groupScope(action.group);
    if (scope !== 'all' && place !== scope && !action.alsoScopes?.includes(scope)) return false;
    if (place === 'memory' || place === 'conversations') return ready;
    if (place === 'files') return !empty && query === debouncedQuery;
    if (action.issue) return true;
    if (issueSearch.filtering) return false;
    return !text || [action.label, action.description, ...(action.keywords ?? [])]
      .some(value => value?.toLowerCase().includes(text));
  });
  const rows = start
    ? START_ACTIONS.flatMap(id => matches.filter(action => action.id === id))
    : wordStartsFirst(matches, text);
  for (const action of [...rows, ...recent]) {
    const group = groups.get(action.group) ?? [];
    group.push(action);
    groups.set(action.group, group);
  }
  const exactIssue = rows.find(row => row.issue?.identifier.toLowerCase() === text);
  const actionGroups = ['Actions', 'Orchestration', 'Navigation', ANYWHERE_PALETTE_GROUP];
  const preferred = [
    exactIssue?.group, 'Files', start ? 'Actions' : 'Conversations', 'Active Workspaces', 'Issues',
    'Running Agents', ...wordStartGroupsFirst(actionGroups, groups, text), 'Workspaces',
    ...[...groups.keys()].filter(group => group.startsWith('Commands · ')).sort(),
    'Observations', 'Memory', 'Memory · Summaries', ...groups.keys(),
  ];
  const order = [...new Set(preferred)].filter((group): group is string => !!group && groups.has(group));
  const busy = searchScope && text.length >= 2 && (!ready || isSearchLoading);
  const showConversationNotices = ready && !isSearchLoading && (scope === 'all' || scope === 'conversations');
  const changeScope = (next: PaletteScope, from: HTMLElement) => {
    setScope(next);
    const palette = from.closest('[cmdk-root]');
    palette?.querySelector<HTMLInputElement>('[cmdk-input]')?.focus();
  };

  const listRef = useRef<HTMLDivElement>(null);
  // In controlled mode cmdk scrolls the previous item before React commits
  // aria-selected. Follow the actual selection once the row has rendered.
  const selected = useCommandState(state => state.value);
  const pointerRow = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const row = listRef.current?.querySelector('[cmdk-item][aria-selected=true]');
    // Hover selects without moving the list. Late results and notices can
    // push the selected row out of view even when its value hasn't changed.
    if (row && row !== pointerRow.current) row.scrollIntoView({ block: 'nearest' });
    pointerRow.current = null;
  }, [selected, searchError, searchResults, isSearchLoading]);

  const nextPage = useRef<{ group: string; index: number } | null>(null);
  // Only deliberate view changes restart selection. A late provider must
  // never move Enter away from a result the operator has already picked.
  useLayoutEffect(() => {
    nextPage.current = null;
    const list = listRef.current;
    if (!list) return;
    list.scrollTop = 0;
    selectRow(list.querySelector<HTMLElement>('[cmdk-item]')?.dataset.value ?? '');
  }, [scope, query, sort, conversationsOrigin, issueSearch.filters, selectRow]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const page = nextPage.current;
    if (!page) {
      // A fresh server page can replace every row, including the one
      // selected when the operator changed the sort or starter.
      if (!list.querySelector('[cmdk-item][aria-selected=true]')) {
        selectRow(list.querySelector<HTMLElement>('[cmdk-item]')?.dataset.value ?? '');
      }
      return;
    }
    if (page.group === 'Conversations' && fetchMore && !expanded) {
      if (searchError) {
        nextPage.current = null;
        selectRow('more-conversations');
      }
      return;
    }
    const group = Array.from(list.querySelectorAll<HTMLElement>('[data-result-group]'))
      .find(element => element.dataset.resultGroup === page.group);
    const row = group?.querySelectorAll<HTMLElement>('[cmdk-item]')[page.index];
    if (!row) return;
    // cmdk selects the first item in its layout effect when the selected
    // Show more row unmounts. Restore the page position after that cleanup.
    const scrollTop = list.scrollTop;
    queueMicrotask(() => {
      if (nextPage.current !== page || !row.isConnected) return;
      nextPage.current = null;
      selectRow(row.dataset.value!);
      list.scrollTop = scrollTop;
      row.scrollIntoView({ block: 'nearest' });
    });
  }, [pageSize, expanded, fetchMore, searchResults, searchError, selectRow]);
  // cmdk handles Enter and arrows on the entire root. Native controls must
  // receive their own keys while Tab and Escape still reach the dialog.
  const controlKeys = (event: React.KeyboardEvent) => {
    if (event.key !== 'Tab' && event.key !== 'Escape') event.stopPropagation();
  };

  const moreInList = scope === 'conversations' && fetchMore > 0 && groups.has('Conversations');
  const errorMessage = ready && searchError && <p role="status" className={styles.status}>
    {searchError === SEARCH_TIMED_OUT ? 'Search timed out after 10 s. Try again.' : `Search unavailable (${searchError}): sign in again / try again`}
  </p>;
  if (!isOpen) return null;
  return (
    <>
      <div className={styles.scopes} role="group" aria-label="Search in" onKeyDown={controlKeys}>
        {MAIN_SCOPES.map(place => (
          <button key={place} type="button" aria-pressed={scope === place}
            onClick={event => changeScope(place, event.currentTarget)}>{SCOPE_LABEL[place]}</button>
        ))}
        <select aria-label="More places to search" data-active={MORE_SCOPES.includes(scope)}
          value={MORE_SCOPES.includes(scope) ? scope : ''}
          onChange={event => changeScope(event.target.value as PaletteScope, event.currentTarget)}>
          <option value="" disabled>More</option>
          {MORE_SCOPES.map(place => <option key={place} value={place}>{SCOPE_LABEL[place]}</option>)}
        </select>
      </div>
      {scope === 'issues' && <div className={styles.filters} onKeyDown={controlKeys}>{issueSearch.controls}</div>}
      {scope === 'conversations' && (
        <div className={styles.filters} onKeyDown={controlKeys}>
          <label>Started by
            <select value={conversationsOrigin} onChange={event => chooseConversationsOrigin(event.target.value as ConversationOriginFilter)}>
              <option value="all">Anyone</option><option value="mine">Me</option><option value="agents">Agents</option>
            </select>
          </label>
          <label>Sort by
            <select value={sort} onChange={event => chooseSort(event.target.value as ConversationSort)}>
              <option value="match">Best match</option><option value="recent">Newest first</option><option value="name">Name</option>
            </select>
          </label>
        </div>
      )}
      <Command.List ref={listRef} className={styles.list}
        onPointerMoveCapture={event => {
          pointerRow.current = (event.target as Element).closest('[cmdk-item][aria-selected=false]');
        }}>
        {issueSearch.failed && <p role="status" className={styles.status}>Could not load all issues. Showing available results.</p>}
        {issueSearch.loading && <p role="status" className={styles.status}>Reading issues…</p>}
        {showIssues && <TicketsBeingRead prefix={issueSearch.prefix ?? undefined} className={styles.status} />}
        {busy && <p role="status" className={styles.status}>
          {scope === 'conversations' ? 'Searching conversations…' : 'Searching conversations & memory…'}
        </p>}
        {!moreInList && errorMessage}
        {showConversationNotices && (
          <PaletteSemanticNotice status={searchResults.conversationSemantic} onClose={onClose} onKeyDown={controlKeys} />
        )}
        {showConversationNotices && searchResults.conversationCoverage?.text && (
          <p role="status" data-testid="palette-coverage-notice" className={styles.status}>{searchResults.conversationCoverage.text}</p>
        )}
        {!order.length && !busy && !issueSearch.loading && !issueSearch.failed && !(ready && searchError) && (
          <Command.Empty className={styles.status}>
            {empty && issueSearch.filtering ? 'No issues match these filters.'
              : empty ? (scope === 'conversations' ? 'Type to search conversations…' : 'Start typing…')
              : searchScope && text.length < 2 ? 'Type at least two characters to search conversations and memory.'
                : showIssues ? <NoTickets prefix={issueSearch.prefix ?? undefined}>{`No results for "${query}"`}</NoTickets>
                : `No results for "${query}"`}
          </Command.Empty>
        )}
        {order.map(group => {
          const actions = groups.get(group)!;
          const place = groupScope(group);
          const conversations = group === 'Conversations';
          const localHits = conversations && !empty;
          const title = conversations && empty ? 'Recent conversations' : group;
          const total = localHits ? searchResults.conversationsTotal : undefined;
          const capped = localHits && searchResults.conversationsTotalCapped;
          const byName = localHits && sort === 'name';
          const serverHasMore = localHits && (searchResults.conversationsHasMore ??
            (total !== undefined ? total > actions.length : actions.length >= (expanded || byName ? MAX_HITS : FIRST_PAGE)));
          const count = total ?? actions.length;
          const limit = scope === 'all' ? 3 : localHits && !expanded ? FIRST_PAGE : pageSize;
          const more = serverHasMore || (localHits && actions.length > limit);
          const remaining = Math.min(total ?? MAX_HITS, MAX_HITS) - limit;
          const seeAll = scope === 'all' && (start || actions.length > limit || conversations);
          const visible = actions.sort((a, b) => {
            if (place === 'conversations') {
              if (sort === 'name' && scope === 'conversations') return a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' });
              // Typed searches already include the server's recency and relevance ranking.
              if (empty) return compareRecentConversations(a, b);
            }
            return (a.rank ?? 0) - (b.rank ?? 0);
          }).slice(0, limit);
          if (group === 'Issues' && scope === 'all' && actions.length > limit) {
            const gather = actions.find(action => action.id === 'gather-prs' && !action.keepOpen);
            if (gather) visible[limit - 1] = gather;
          }
          return (
            <Command.Group key={group} data-result-group={group} value={group}>
              <div className={styles.heading}>
                <h3>{title}</h3>
                {conversations && scope === 'all' && conversationsOrigin !== 'all' && <span>{conversationsOrigin === 'mine' ? 'Me' : 'Agents'}</span>}
                {seeAll ? (
                  <button type="button" onKeyDown={controlKeys} onClick={event => changeScope(place, event.currentTarget)}>
                    {start || total === undefined && serverHasMore ? 'See all' : `View ${count}${capped ? '+' : ''} matches`}
                    <ChevronRight size={14} />
                  </button>
                ) : <span>{count}{capped || (total === undefined && serverHasMore) ? '+' : ''}</span>}
              </div>
              {scope === 'conversations' && byName && (serverHasMore || capped) && <p role="status" className={styles.status}>
                Only the first {actions.length} matches are sorted by name. Narrow your search to see others.
              </p>}
              {visible.map(action => {
                const date = formatHitDate(action.sortTs ?? null);
                return (
                  <div className={styles.row} key={action.id}>
                    <Command.Item className={styles.item} value={action.id} onSelect={() => handleSelect(action)}>
                      <action.icon size={16} className={action.destructive ? 'text-destructive' : undefined} />
                      <div className="min-w-0 flex-1">
                        <p className={styles.title}><ActionLabel action={action} terms={highlightTerms} onSelect={handleSelect} /></p>
                        {!start && action.description && <p className={styles.detail}><Highlighted text={action.description} terms={highlightTerms} /></p>}
                        {!!action.excerptSegments?.length && (
                          <p className={styles.detail}>{action.excerptSegments.map((segment, i) => (
                            <span key={i} className={segment.kind === 'match' ? HIGHLIGHT_CLASS : undefined}>{segment.value}</span>
                          ))}</p>
                        )}
                        {(action.issue || action.meta || date) && <div className={styles.meta}>
                          {action.issue && <SearchIssueMeta issue={action.issue} wordsOf={wordsOf} branch={action.branch} onOpen={() => handleSelect(action)} />}
                          {action.meta?.map((label, i) => <span key={i}>{label}</span>)}
                          {date && <time>{date}</time>}
                        </div>}
                      </div>
                      {date && <time className={styles.date}>{date}</time>}
                      <CornerDownLeft size={14} className={styles.enter} />
                    </Command.Item>
                    {action.issue?.url && <SearchTrackerLink issue={action.issue} />}
                  </div>
                );
              })}
              {scope !== 'all' && !localHits && actions.length > limit && (
                <Command.Item className={styles.item} value={'more-' + group} onSelect={() => {
                  nextPage.current = { group, index: limit };
                  setPageSize(limit + 50);
                }}>
                  Show more {title.toLowerCase()}
                </Command.Item>
              )}
              {localHits && moreInList && errorMessage}
              {scope === 'conversations' && more && (
                expanded ? !byName && !searchError && <p className={styles.status}>Narrow your search to see other conversations.</p> :
                  <Command.Item className={styles.item} value="more-conversations" onSelect={() => {
                    if (busy) return;
                    nextPage.current = { group, index: visible.length };
                    if (!byName) setIsSearchLoading(true);
                    setSearchError(null);
                    setMoreRequests(count => count + 1);
                  }}>
                    {total !== undefined && !capped && remaining > 0
                      ? `Show ${remaining} more conversations` : 'Show more conversations'}
                  </Command.Item>
              )}
            </Command.Group>
          );
        })}
      </Command.List>
      <div className={styles.footer}>
        <kbd>↑ ↓</kbd> Move <kbd>Enter</kbd> Open <kbd>Esc</kbd> Close
        <span>Find a conversation <kbd>{currentPlatform() === 'mac' ? '⌘' : 'Ctrl'} J</kbd></span>
      </div>
    </>
  );
}
