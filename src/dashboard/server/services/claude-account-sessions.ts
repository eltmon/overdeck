/**
 * PAN-6352 WI-5: live Claude Code panes still on an old sign-in, plus
 * previously failed moves. See .pan/drafts/PAN-6352.md "Stranded session".
 *
 * `kind` can only ever be 'uat' once a persisted discriminator between a
 * plain test agent and a UAT agent exists — today both spawn with
 * `role: 'test'` (src/lib/cloister/specialists-spawn.ts), so a UAT agent's
 * row reads as kind 'test'. AC-1 (stranded-detection) tests the six kinds
 * that are actually reachable: conversation, work, plan, review, runner,
 * agent.
 */
import { isSameClaudeAccount, readClaudeLaunchAccount, readTranscriptAccountEvidence, type ClaudeLaunchAccount, type TranscriptAccountEvidence } from '../../../lib/claude-account.js';
import { readClaudeSignInIdentity, type ClaudeSignInIdentity } from '../../../lib/claude-auth.js';
import { listAgentStatesAsync, type AgentState } from '../../../lib/agents/agent-state-read.js';
import { isSessionAtTurnBoundary } from '../../../lib/agents/liveness.js';
import { resolveJsonlPath } from '../../../lib/agents/transcript-resolver.js';
import { isAgentConversationName, listConversations, type LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { sessionOwners } from '../../../lib/overdeck/conversation-clear-chain.js';
import { listLiveConversationSessions } from '../../../lib/overdeck/conversation-liveness.js';
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { listLiveAgentPanes } from '../../../lib/terminal-backends/inventory.js';
import { conversationRoute } from './plan-usage-affected.js';

export type StrandedKind = 'conversation' | 'work' | 'plan' | 'review' | 'test' | 'uat' | 'runner' | 'agent';

export type StrandedReason = 'launched-on-old-account' | 'refused' | 'move-failed';

export interface StrandedSession {
  readonly key: string;
  readonly kind: StrandedKind;
  readonly label: string;
  readonly issueId: string | null;
  readonly reason: StrandedReason;
  readonly busy: boolean;
  readonly lastError: string | null;
  readonly live: boolean;
  readonly queued: boolean;
}

export interface StrandedSessionsStatus {
  readonly signedIn: boolean;
  readonly sessions: StrandedSession[];
  readonly checkedAt: string;
}

export interface StrandedDeps {
  now: () => number;
  readSignIn: () => Promise<ClaudeSignInIdentity | null>;
  listLivePanes: () => Promise<readonly { readonly agentId: string }[] | null>;
  listLiveConversationNames: () => Promise<ReadonlySet<string> | null>;
  listAgents: (options: { skip: (name: string) => boolean }) => Promise<AgentState[]>;
  listConversations: () => LegacyConversation[];
  resolveAgentTranscriptPath: (agentId: string, workspace: string) => Promise<string | null>;
  resolveConversationTranscriptPath: (conv: LegacyConversation) => Promise<string | null>;
  readLaunchAccount: (key: string) => Promise<ClaudeLaunchAccount | null>;
  readTranscriptEvidence: (path: string) => Promise<TranscriptAccountEvidence | null>;
  isAtTurnBoundary: (key: string) => boolean;
  /** PAN-6352: the sequencer runner's fixed agent id (src/lib/backlog/sequencer-agent.ts), lazily loaded to avoid a static import of the heavy agents module. */
  sequencerAgentId: () => Promise<string>;
}

const defaultDeps: StrandedDeps = {
  now: () => Date.now(),
  readSignIn: () => readClaudeSignInIdentity(),
  listLivePanes: () => listLiveAgentPanes(),
  listLiveConversationNames: () => listLiveConversationSessions(),
  listAgents: (options) => listAgentStatesAsync(options),
  listConversations: () => listConversations(),
  resolveAgentTranscriptPath: (agentId, workspace) => resolveJsonlPath(agentId, workspace),
  resolveConversationTranscriptPath: (conv) => resolveSessionFile(conv),
  readLaunchAccount: (key) => readClaudeLaunchAccount(key),
  readTranscriptEvidence: (path) => readTranscriptAccountEvidence(path),
  isAtTurnBoundary: (key) => isSessionAtTurnBoundary(key),
  sequencerAgentId: async () => (await import('../../../lib/backlog/sequencer-agent.js')).SEQUENCER_AGENT_ID,
};

/** Written by `stranded-move` (WI-6); read here so a key that moved off the live inventory still shows its last failure. */
export interface StrandedFailureEntry {
  readonly kind: StrandedKind;
  readonly label: string;
  readonly issueId: string | null;
  readonly error: string;
}

const strandedFailures = new Map<string, StrandedFailureEntry>();
const strandedMoveQueue = new Set<string>();

/** Records a move failure for `key`; replaces any existing entry. */
export function recordStrandedMoveFailure(key: string, entry: StrandedFailureEntry): void {
  strandedFailures.set(key, entry);
}

/** Clears a move failure for `key` (a later move succeeded). */
export function clearStrandedMoveFailure(key: string): void {
  strandedFailures.delete(key);
}

/** Adds `key` to the move queue (a busy row that a move attempt could not act on). */
export function queueStrandedMove(key: string): void {
  strandedMoveQueue.add(key);
}

/** Removes `key` from the move queue. */
export function unqueueStrandedMove(key: string): void {
  strandedMoveQueue.delete(key);
}

/** Test seam: clears the in-memory failure map, move queue and the 5 s cache. */
export function resetClaudeAccountSessionsForTests(): void {
  strandedFailures.clear();
  strandedMoveQueue.clear();
  cachedStatus = null;
  cachedAt = 0;
  inFlight = null;
}

const AGENT_KIND_ROLES: ReadonlySet<string> = new Set(['work', 'plan', 'review', 'test']);

function kindForAgent(agent: AgentState, sequencerAgentId: string): StrandedKind {
  if (agent.id === sequencerAgentId || agent.role === 'sequencer') return 'runner';
  if (AGENT_KIND_ROLES.has(agent.role)) return agent.role as StrandedKind;
  return 'agent';
}

/** `refused` when the newest refusal is at/after the launch stamp; else `launched-on-old-account` when the launch account differs; else not stranded. */
function reasonFor(
  signIn: ClaudeSignInIdentity,
  stamp: ClaudeLaunchAccount | null,
  evidence: TranscriptAccountEvidence | null,
): StrandedReason | null {
  if (evidence?.refusedAt && (!stamp || evidence.refusedAt >= stamp.launchedAt)) return 'refused';
  const launchAccount = stamp ?? evidence?.owner ?? null;
  if (launchAccount && !isSameClaudeAccount(launchAccount, signIn)) return 'launched-on-old-account';
  return null;
}

async function strandedAgentRows(
  deps: StrandedDeps,
  signIn: ClaudeSignInIdentity,
  liveNames: ReadonlySet<string>,
): Promise<StrandedSession[]> {
  const sequencerAgentId = await deps.sequencerAgentId();
  const agents = await deps.listAgents({ skip: (name) => !liveNames.has(name) });
  const rows: StrandedSession[] = [];
  for (const agent of agents) {
    if (conversationRoute({ harness: agent.harness ?? null, model: agent.model || null }) !== 'claude-native') continue;
    const [stamp, path] = await Promise.all([
      deps.readLaunchAccount(agent.id),
      deps.resolveAgentTranscriptPath(agent.id, agent.workspace),
    ]);
    const evidence = path ? await deps.readTranscriptEvidence(path) : null;
    const reason = reasonFor(signIn, stamp, evidence);
    if (!reason) continue;
    rows.push({
      key: agent.id,
      kind: kindForAgent(agent, sequencerAgentId),
      label: agent.issueId ?? agent.id,
      issueId: agent.issueId ?? null,
      reason,
      busy: reason === 'refused' ? false : !deps.isAtTurnBoundary(agent.id),
      lastError: strandedFailures.get(agent.id)?.error ?? null,
      live: true,
      queued: strandedMoveQueue.has(agent.id),
    });
  }
  return rows;
}

async function strandedConversationRows(
  deps: StrandedDeps,
  signIn: ClaudeSignInIdentity,
  liveNames: ReadonlySet<string>,
): Promise<StrandedSession[]> {
  const candidates = sessionOwners(
    deps.listConversations().filter((conv) =>
      conv.status === 'active'
      && !conv.archivedAt
      && liveNames.has(conv.tmuxSession)
      && !isAgentConversationName(conv.name)
      && conversationRoute(conv) === 'claude-native'),
  );
  const rows: StrandedSession[] = [];
  for (const conv of candidates) {
    const [stamp, path] = await Promise.all([
      deps.readLaunchAccount(conv.tmuxSession),
      deps.resolveConversationTranscriptPath(conv),
    ]);
    const evidence = path ? await deps.readTranscriptEvidence(path) : null;
    const reason = reasonFor(signIn, stamp, evidence);
    if (!reason) continue;
    rows.push({
      key: conv.tmuxSession,
      kind: 'conversation',
      label: conv.title ?? conv.name,
      issueId: conv.issueId,
      reason,
      busy: reason === 'refused' ? false : !deps.isAtTurnBoundary(conv.tmuxSession),
      lastError: strandedFailures.get(conv.tmuxSession)?.error ?? null,
      live: true,
      queued: strandedMoveQueue.has(conv.tmuxSession),
    });
  }
  return rows;
}

/** Failure-map rows for keys not already live-listed (a pane the operator closed, or one still mid-move). */
function moveFailedRows(listedKeys: ReadonlySet<string>): StrandedSession[] {
  const rows: StrandedSession[] = [];
  for (const [key, entry] of strandedFailures) {
    if (listedKeys.has(key)) continue;
    rows.push({
      key,
      kind: entry.kind,
      label: entry.label,
      issueId: entry.issueId,
      reason: 'move-failed',
      busy: false,
      lastError: entry.error,
      live: false,
      queued: strandedMoveQueue.has(key),
    });
  }
  return rows;
}

async function computeStrandedSessions(overrides: Partial<StrandedDeps>): Promise<StrandedSessionsStatus> {
  const deps: StrandedDeps = { ...defaultDeps, ...overrides };
  const checkedAt = new Date(deps.now()).toISOString();
  const signIn = await deps.readSignIn();
  if (!signIn) {
    return { signedIn: false, sessions: moveFailedRows(new Set()), checkedAt };
  }

  const [panes, convNames] = await Promise.all([deps.listLivePanes(), deps.listLiveConversationNames()]);
  const liveNames = new Set<string>();
  for (const pane of panes ?? []) liveNames.add(pane.agentId);
  for (const name of convNames ?? []) liveNames.add(name);

  const [agentRows, conversationRows] = await Promise.all([
    strandedAgentRows(deps, signIn, liveNames),
    strandedConversationRows(deps, signIn, liveNames),
  ]);
  const sessions = [...conversationRows, ...agentRows];
  const listedKeys = new Set(sessions.map((row) => row.key));
  sessions.push(...moveFailedRows(listedKeys));

  return { signedIn: true, sessions, checkedAt };
}

const CACHE_TTL_MS = 5_000;
let cachedStatus: StrandedSessionsStatus | null = null;
let cachedAt = 0;
let inFlight: Promise<StrandedSessionsStatus> | null = null;

/**
 * Live Claude Code panes still on an old sign-in, plus failed-move rows.
 * Served from a 5 s cache shared by concurrent callers; `opts.fresh` bypasses it.
 */
export async function listStrandedSessions(
  deps: Partial<StrandedDeps> = {},
  opts: { fresh?: boolean } = {},
): Promise<StrandedSessionsStatus> {
  const now = (deps.now ?? defaultDeps.now)();
  if (!opts.fresh && cachedStatus && now - cachedAt < CACHE_TTL_MS) return cachedStatus;
  if (!opts.fresh && inFlight) return inFlight;

  const run = (async () => {
    try {
      const status = await computeStrandedSessions(deps);
      cachedStatus = status;
      cachedAt = now;
      return status;
    } finally {
      inFlight = null;
    }
  })();
  if (!opts.fresh) inFlight = run;
  return run;
}
