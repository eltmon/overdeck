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
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isSameClaudeAccount, readClaudeLaunchAccount, readTranscriptAccountEvidence, type ClaudeLaunchAccount, type TranscriptAccountEvidence } from '../../../lib/claude-account.js';
import { registerStrandedSessionMover, runInsideAccountMove, type StrandedUseOutcome, type StrandedUseTrigger } from '../../../lib/claude-account-use.js';
import { readClaudeSignInIdentity, type ClaudeSignInIdentity } from '../../../lib/claude-auth.js';
import { getAgentStateFilePath, listAgentStatesAsync, type AgentState } from '../../../lib/agents/agent-state-read.js';
import { isSessionAtTurnBoundary } from '../../../lib/agents/liveness.js';
import { resolveJsonlPath } from '../../../lib/agents/transcript-resolver.js';
import { isAgentConversationName, listConversations, type LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { sessionOwners } from '../../../lib/overdeck/conversation-clear-chain.js';
import { listLiveConversationSessions } from '../../../lib/overdeck/conversation-liveness.js';
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { listLiveAgentPanes } from '../../../lib/terminal-backends/inventory.js';
import { conversationRoute } from './plan-usage-affected.js';

export type StrandedKind = 'conversation' | 'work' | 'plan' | 'review' | 'test' | 'uat' | 'runner' | 'agent';

export type StrandedReason = 'launched-on-old-account' | 'refused' | 'move-failed';

export interface StrandedSession {
  readonly key: string;
  readonly kind: StrandedKind;
  readonly label: string;
  readonly issueId: string | null;
  /** The conversation row id `/conv/<id>` opens: set for a conversation row, and for an agent row with no issue that owns a conversation pane (the runner). Else null. */
  readonly conversationId: number | null;
  /** The agent id for an agent row; null for a conversation row. */
  readonly agentId: string | null;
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
  /** False when both listLivePanes and listLiveConversationNames answered null — liveness is unknown, not confirmed empty. */
  readonly discoveryAvailable: boolean;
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
  /** Whether an agent id still has a state.json at all, live or not — used to drop a stale failure entry for a deleted agent. */
  agentStateFileExists: (agentId: string) => boolean;
}

const defaultDeps: StrandedDeps = {
  now: () => Date.now(),
  readSignIn: () => readClaudeSignInIdentity(),
  listLivePanes: () => listLiveAgentPanes(),
  listLiveConversationNames: () => listLiveConversationSessions(),
  agentStateFileExists: (agentId) => existsSync(getAgentStateFilePath(agentId)),
  listAgents: (options) => listAgentStatesAsync(options),
  listConversations: () => listConversations(),
  resolveAgentTranscriptPath: (agentId, workspace) => resolveJsonlPath(agentId, workspace),
  resolveConversationTranscriptPath: (conv) => resolveSessionFile(conv),
  readLaunchAccount: (key) => readClaudeLaunchAccount(key),
  readTranscriptEvidence: (path) => readTranscriptAccountEvidence(path),
  isAtTurnBoundary: (key) => isSessionAtTurnBoundary(key),
  // PAN-1999: per-project sequencers match on role === 'sequencer'; this id covers the legacy global run.
  sequencerAgentId: async () => (await import('../../../lib/backlog/sequencer-agent.js')).LEGACY_SEQUENCER_AGENT_ID,
};

/** Written by `stranded-move` (WI-6); read here so a key that moved off the live inventory still shows its last failure. */
export interface StrandedFailureEntry {
  readonly kind: StrandedKind;
  readonly label: string;
  readonly issueId: string | null;
  readonly error: string;
}

/** A busy row a move attempt could not act on, queued for a later retry (WI-10). */
export interface StrandedQueueEntry {
  readonly kind: StrandedKind;
  readonly label: string;
  readonly issueId: string | null;
  readonly queuedAt: number;
}

const strandedFailures = new Map<string, StrandedFailureEntry>();
const strandedMoveQueue = new Map<string, StrandedQueueEntry>();

/**
 * Every persistence write runs through this chain, one at a time: a bare
 * `void persistClaudeAccountMoves()` per mutator would let concurrent writes
 * race on the same `${path}.tmp-${pid}` name (two calls in the same process
 * share a PID) and could still be mid-flight when a test's `afterEach` tears
 * its temp OVERDECK_HOME down. `flushClaudeAccountMovesForTests()` awaits it.
 */
let pendingPersist: Promise<void> = Promise.resolve();

function schedulePersist(): void {
  pendingPersist = pendingPersist.then(() => persistClaudeAccountMoves());
}

/** Test seam: resolves once every scheduled persistence write has settled. */
export async function flushClaudeAccountMovesForTests(): Promise<void> {
  await pendingPersist;
}

/** Records a move failure for `key`; replaces any existing entry. Persists (fire-and-forget). */
export function recordStrandedMoveFailure(key: string, entry: StrandedFailureEntry): void {
  strandedFailures.set(key, entry);
  schedulePersist();
}

/** Clears a move failure for `key` (a later move succeeded). Persists (fire-and-forget). */
export function clearStrandedMoveFailure(key: string): void {
  strandedFailures.delete(key);
  schedulePersist();
}

/**
 * Adds `key` to the move queue (a busy row a move attempt could not act on)
 * and arms the 15 s retry timer. An already-queued key keeps its original
 * `queuedAt`, so the 30-minute expiry counts from when it first went busy,
 * not from the most recent re-queue. Persists (fire-and-forget).
 */
export function queueStrandedMove(key: string, info: { kind: StrandedKind; label: string; issueId: string | null }): void {
  const existing = strandedMoveQueue.get(key);
  strandedMoveQueue.set(key, { ...info, queuedAt: existing?.queuedAt ?? Date.now() });
  scheduleQueueTick();
  schedulePersist();
}

/** Removes `key` from the move queue. Persists (fire-and-forget). */
export function unqueueStrandedMove(key: string): void {
  strandedMoveQueue.delete(key);
  schedulePersist();
}

/** Test seam: clears the in-memory failure map, move queue, the 5 s cache, the retry timer, and a stuck move-running flag. */
export function resetClaudeAccountSessionsForTests(): void {
  strandedFailures.clear();
  strandedMoveQueue.clear();
  cachedStatus = null;
  cachedAt = 0;
  inFlight = null;
  moveRunning = false;
  loadedPersistedMoves = false;
  if (queueTimer) {
    clearTimeout(queueTimer);
    queueTimer = null;
  }
  queueDepsOverride = null;
  pendingPersist = Promise.resolve();
  currentMove = null;
  refusalMovedAt.clear();
  refusalTickRunning = false;
  if (refusalTimer) {
    clearInterval(refusalTimer);
    refusalTimer = null;
  }
  registerStrandedSessionMover(null);
}

/** Test seam: the deps the 15 s retry timer, the 15 s refusal timer and the registered use mover pass, with no caller to pass deps through. */
export function setStrandedMoveDepsForTests(deps: Partial<UseMoveDeps> | null): void {
  queueDepsOverride = deps;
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
  conversationIdFor: (key: string) => number | null,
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
    const kind = kindForAgent(agent, sequencerAgentId);
    const issueId = rowIssueId(kind, agent.issueId ?? null);
    rows.push({
      key: agent.id,
      kind,
      label: agent.issueId ?? agent.id,
      issueId,
      conversationId: issueId === null ? conversationIdFor(agent.id) : null,
      agentId: agent.id,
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
      conversationId: conv.id,
      agentId: null,
      reason,
      busy: reason === 'refused' ? false : !deps.isAtTurnBoundary(conv.tmuxSession),
      lastError: strandedFailures.get(conv.tmuxSession)?.error ?? null,
      live: true,
      queued: strandedMoveQueue.has(conv.tmuxSession),
    });
  }
  return rows;
}

/** tmuxSession → session-owner conversation id, built at most once per scan (NFR-6). */
function conversationIdLookup(deps: StrandedDeps): (key: string) => number | null {
  let byKey: Map<string, number> | null = null;
  return (key) => {
    byKey ??= new Map(sessionOwners(deps.listConversations()).map((conv) => [conv.tmuxSession, conv.id]));
    return byKey.get(key) ?? null;
  };
}

/** The runner's state issueId is its own agent id, not an issue (D-3). */
function rowIssueId(kind: StrandedKind, issueId: string | null): string | null {
  return kind === 'runner' ? null : issueId;
}

/** Whether a failed key's agent or conversation row still exists at all (regardless of liveness). */
function failureEntryStillExists(key: string, entry: StrandedFailureEntry, deps: StrandedDeps): boolean {
  if (entry.kind === 'conversation') return deps.listConversations().some((conv) => conv.tmuxSession === key);
  return deps.agentStateFileExists(key);
}

/**
 * Drops a failure entry once it no longer belongs on the banner: the key
 * came back live (recovered by some other path — an operator Resume, or the
 * pipeline relaunching it), or its agent/conversation row was deleted. Either
 * way a stuck `move-failed` row with no remedy would otherwise persist
 * forever (only a successful move clears one, and the move verbs refuse a
 * healthy or nonexistent target).
 */
function reconcileStaleFailures(liveNames: ReadonlySet<string>, listedKeys: ReadonlySet<string>, deps: StrandedDeps): void {
  for (const [key, entry] of strandedFailures) {
    if (listedKeys.has(key)) continue;
    if (liveNames.has(key) || !failureEntryStillExists(key, entry, deps)) clearStrandedMoveFailure(key);
  }
}

/** Failure-map rows for keys not already live-listed (a pane the operator closed, or one still mid-move). */
function moveFailedRows(listedKeys: ReadonlySet<string>, conversationIdFor: (key: string) => number | null): StrandedSession[] {
  const rows: StrandedSession[] = [];
  for (const [key, entry] of strandedFailures) {
    if (listedKeys.has(key)) continue;
    const isConversation = entry.kind === 'conversation';
    const issueId = rowIssueId(entry.kind, entry.issueId);
    rows.push({
      key,
      kind: entry.kind,
      label: entry.label,
      issueId,
      conversationId: isConversation || issueId === null ? conversationIdFor(key) : null,
      agentId: isConversation ? null : key,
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
  const conversationIdFor = conversationIdLookup(deps);
  const checkedAt = new Date(deps.now()).toISOString();
  const signIn = await deps.readSignIn();
  if (!signIn) {
    return { signedIn: false, sessions: moveFailedRows(new Set(), conversationIdFor), checkedAt, discoveryAvailable: true };
  }

  const [panes, convNames] = await Promise.all([deps.listLivePanes(), deps.listLiveConversationNames()]);
  const discoveryAvailable = panes !== null || convNames !== null;
  const liveNames = new Set<string>();
  for (const pane of panes ?? []) liveNames.add(pane.agentId);
  for (const name of convNames ?? []) liveNames.add(name);

  const [agentRows, conversationRows] = await Promise.all([
    strandedAgentRows(deps, signIn, liveNames, conversationIdFor),
    strandedConversationRows(deps, signIn, liveNames),
  ]);
  const sessions = [...conversationRows, ...agentRows];
  const listedKeys = new Set(sessions.map((row) => row.key));
  reconcileStaleFailures(liveNames, listedKeys, deps);
  sessions.push(...moveFailedRows(listedKeys, conversationIdFor));

  return { signedIn: true, sessions, checkedAt, discoveryAvailable };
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
  await loadPersistedClaudeAccountMoves();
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

function invalidateStrandedSessionsCache(): void {
  cachedStatus = null;
  cachedAt = 0;
}

// ─── WI-6: move stranded sessions ────────────────────────────────────────────

export interface MoveStrandedResult {
  readonly moved: string[];
  readonly busy: string[];
  readonly gone: string[];
  readonly failed: { readonly key: string; readonly error: string }[];
}

export class MoveAlreadyRunningError extends Error {
  constructor() {
    super('A move is already running');
    this.name = 'MoveAlreadyRunningError';
  }
}

export interface MoveDeps extends StrandedDeps {
  restartConversationSession: (
    conv: LegacyConversation,
    resolveDeps: { resolveSessionFile: (conv: LegacyConversation) => Promise<string | null> },
  ) => Promise<'restarted' | 'failed'>;
  conversationHarnessAlive: (key: string) => Promise<boolean>;
  /** Default: `Effect.runPromise(stopAgent(agentId, cause))`. Always 'system' — never 'operator' (that sets the stoppedByUser gate the immediate resume would have to clear). */
  stopAgent: (agentId: string, cause?: 'system') => Promise<{ outcome: 'closed' | 'absent' } | { outcome: 'failed'; reason: string }>;
  /** No message: the only input a resumed pane gets is this verb's own continue prompt (FR-9). */
  resumeAgent: (agentId: string) => Promise<{ success: boolean; error?: string }>;
  sleep: (ms: number) => Promise<void>;
}

const defaultMoveDeps: MoveDeps = {
  ...defaultDeps,
  restartConversationSession: async (conv, resolveDeps) =>
    (await import('../../../lib/overdeck/conversation-restart-all.js')).restartConversationSession(conv, resolveDeps),
  conversationHarnessAlive: async (key) => (await import('../../../lib/overdeck/conversation-liveness.js')).conversationHarnessAlive(key),
  stopAgent: async (agentId, cause) => {
    const { Effect } = await import('effect');
    const { stopAgent: stopAgentEffect } = await import('../../../lib/agents/termination.js');
    return Effect.runPromise(stopAgentEffect(agentId, cause ?? 'system'));
  },
  resumeAgent: async (agentId) => (await import('../../../lib/agents/resume.js')).resumeAgent(agentId),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const RELAUNCH_EXITED_ERROR = 'The relaunched session exited; open it to see why';
const RESTART_FAILED_ERROR = 'Restart failed; see the dashboard log';

let moveRunning = false;
/** The running move, so a use move can wait for it (PAN-6360 NFR-2). */
let currentMove: Promise<MoveStrandedResult> | null = null;

/**
 * Moves every stranded session (or just `keys`) onto the current sign-in,
 * one at a time, using each row's existing verb. A key not in the freshly
 * recomputed list goes to `gone`. Never delivers a message, a `pan tell`, or
 * keystrokes to a stranded pane (FR-9) — `resumeAgent`'s own continue prompt
 * is the only input a relaunched pane receives.
 */
export async function moveStrandedSessions(
  keys: readonly string[] | null,
  overrides: Partial<MoveDeps> = {},
): Promise<MoveStrandedResult> {
  if (moveRunning) throw new MoveAlreadyRunningError();
  moveRunning = true;
  // PAN-6360: a delivery made inside a move (resumeAgent's continue prompt,
  // a conversation's resume notice) must never start a second move.
  const run = runInsideAccountMove(() => moveStrandedSessionsLocked(keys, overrides));
  currentMove = run;
  try {
    return await run;
  } finally {
    moveRunning = false;
    currentMove = null;
  }
}

async function moveStrandedSessionsLocked(
  keys: readonly string[] | null,
  overrides: Partial<MoveDeps>,
): Promise<MoveStrandedResult> {
  const deps: MoveDeps = { ...defaultMoveDeps, ...overrides };
  const status = await listStrandedSessions(deps, { fresh: true });
  const byKey = new Map(status.sessions.map((row) => [row.key, row]));

  const result: MoveStrandedResult = { moved: [], busy: [], gone: [], failed: [] };
  const fail = (row: StrandedSession, error: string): void => {
    result.failed.push({ key: row.key, error });
    recordStrandedMoveFailure(row.key, { kind: row.kind, label: row.label, issueId: row.issueId, error });
  };
  const succeed = (row: StrandedSession): void => {
    result.moved.push(row.key);
    clearStrandedMoveFailure(row.key);
    unqueueStrandedMove(row.key);
  };

  const selected = (keys ?? [...byKey.keys()]).map((key) => byKey.get(key) ?? null);
  if (keys) {
    for (let i = 0; i < keys.length; i += 1) {
      if (selected[i] === null) {
        // Discovery unavailable (Herdr did not answer): an unmatched key's
        // liveness is unknown, not confirmed absent. Leave it queued for
        // the next retry tick instead of reporting it gone.
        if (!status.discoveryAvailable) continue;
        result.gone.push(keys[i]!);
        unqueueStrandedMove(keys[i]!); // no longer listed; a moved-or-gone key always leaves the queue
      }
    }
  }

  for (const row of selected) {
    if (!row) continue;
    if (row.busy) {
      result.busy.push(row.key);
      queueStrandedMove(row.key, { kind: row.kind, label: row.label, issueId: row.issueId });
      continue;
    }
    // Re-read turn state immediately before acting: the scan's busy:false
    // can go stale while earlier rows wait (each conversation restart's own
    // 10 s alive-check widens the window further). A short gap between this
    // check and the close/restart call below remains either way. Only
    // 'launched-on-old-account' rows can be busy by definition — busy is
    // always false for 'refused'/'move-failed' regardless of turn state.
    if (row.reason === 'launched-on-old-account' && !deps.isAtTurnBoundary(row.key)) {
      result.busy.push(row.key);
      queueStrandedMove(row.key, { kind: row.kind, label: row.label, issueId: row.issueId });
      continue;
    }

    // One row's verb (e.g. the default stopAgent's Effect.runPromise over
    // FsError | TmuxError) can reject outright; a per-row catch keeps that
    // from ending the loop before every other row is attempted.
    try {
      if (row.kind === 'conversation') {
        const conv = deps.listConversations().find((c) => c.tmuxSession === row.key);
        if (!conv) {
          fail(row, 'Conversation no longer exists');
          continue;
        }
        const outcome = await deps.restartConversationSession(conv, { resolveSessionFile: deps.resolveConversationTranscriptPath });
        if (outcome !== 'restarted') {
          fail(row, RESTART_FAILED_ERROR);
          continue;
        }
        await deps.sleep(10_000);
        if (await deps.conversationHarnessAlive(row.key)) succeed(row);
        else fail(row, RELAUNCH_EXITED_ERROR);
        continue;
      }

      if (row.kind === 'runner') {
        const close = await deps.stopAgent(row.key);
        if (close.outcome === 'failed') fail(row, close.reason);
        else succeed(row);
        continue;
      }

      if (row.live) {
        const close = await deps.stopAgent(row.key);
        if (close.outcome === 'failed') {
          fail(row, `Could not close the old pane: ${close.reason}`);
          continue;
        }
      }
      const resumed = await deps.resumeAgent(row.key);
      if (resumed.success) succeed(row);
      else fail(row, resumed.error ?? 'Resume failed');
    } catch (error) {
      fail(row, error instanceof Error ? error.message : String(error));
    }
  }

  invalidateStrandedSessionsCache();
  await pendingPersist;
  return result;
}

// ─── WI-10: move queue persistence and the 15 s retry timer ─────────────────

/** `~/.overdeck/claude-account-moves.json` — the failure map and move queue (D-5 shape). */
function claudeAccountMovesPath(): string {
  return join(getOverdeckHome(), 'claude-account-moves.json');
}

/**
 * Writes the failure map and move queue to disk: temp file plus rename, mode
 * 0600. Both maps carry only kind/label/issueId/error/queuedAt — never a
 * token, uuid or email.
 */
async function persistClaudeAccountMoves(): Promise<void> {
  const path = claudeAccountMovesPath();
  try {
    await mkdir(dirname(path), { recursive: true });
    const body = JSON.stringify({
      failed: Object.fromEntries(strandedFailures),
      queued: Object.fromEntries(strandedMoveQueue),
    });
    const temp = `${path}.tmp-${process.pid}`;
    await writeFile(temp, body, { mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    console.warn(`[claude-account-sessions] could not persist move state: ${error instanceof Error ? error.message : String(error)}`);
  }
}

let loadedPersistedMoves = false;

/**
 * Loads the failure map and move queue once per process, on the first
 * `listStrandedSessions` call. A missing or unreadable file means empty
 * maps — the in-memory state is already empty at that point.
 */
async function loadPersistedClaudeAccountMoves(): Promise<void> {
  if (loadedPersistedMoves) return;
  loadedPersistedMoves = true;
  try {
    const raw = await readFile(claudeAccountMovesPath(), 'utf-8');
    const parsed = JSON.parse(raw) as { failed?: Record<string, StrandedFailureEntry>; queued?: Record<string, StrandedQueueEntry> };
    for (const [key, entry] of Object.entries(parsed.failed ?? {})) strandedFailures.set(key, entry);
    for (const [key, entry] of Object.entries(parsed.queued ?? {})) strandedMoveQueue.set(key, entry);
  } catch {
    // Missing or unreadable: leave the maps empty.
  }
  if (strandedMoveQueue.size > 0) scheduleQueueTick();
}

const QUEUE_TICK_MS = 15_000;
const QUEUE_MAX_AGE_MS = 30 * 60 * 1000;
const QUEUE_EXPIRED_ERROR = 'Still busy after 30 minutes; click Move now to retry';

let queueTimer: ReturnType<typeof setTimeout> | null = null;
/** Test seam only: deps for the timer's own `moveStrandedSessions` call, which has no caller to pass deps through. */
let queueDepsOverride: Partial<UseMoveDeps> | null = null;

function scheduleQueueTick(): void {
  if (queueTimer || strandedMoveQueue.size === 0) return;
  queueTimer = setTimeout(() => {
    queueTimer = null;
    void queueTick();
  }, QUEUE_TICK_MS);
  queueTimer.unref?.();
}

/** Drops queue entries older than 30 minutes as a failure; never throws. */
function expireStaleQueueEntries(): void {
  const now = Date.now();
  for (const [key, entry] of strandedMoveQueue) {
    if (now - entry.queuedAt <= QUEUE_MAX_AGE_MS) continue;
    strandedMoveQueue.delete(key);
    recordStrandedMoveFailure(key, { kind: entry.kind, label: entry.label, issueId: entry.issueId, error: QUEUE_EXPIRED_ERROR });
  }
}

/** One 15 s retry tick: expire stale entries, then retry the rest through `moveStrandedSessions` itself. Reschedules while the queue is non-empty. */
async function queueTick(): Promise<void> {
  expireStaleQueueEntries();
  if (strandedMoveQueue.size > 0 && !moveRunning) {
    try {
      await moveStrandedSessions([...strandedMoveQueue.keys()], queueDepsOverride ?? {});
    } catch {
      // MoveAlreadyRunningError or any other throw: the next tick retries.
    }
  }
  await pendingPersist;
  if (strandedMoveQueue.size > 0) scheduleQueueTick();
}


// ─── PAN-6360: move a stranded session when it is next used ─────────────────

/** NFR-2: a use move waits this long for a running move, then lets the delivery go ahead unmoved. */
const USE_MOVE_LOCK_WAIT_MS = 30_000;
const REFUSAL_TICK_MS = 15_000;
/** FR-4: a key the refusal watcher moved within this window and refused again is not moved again. */
const REFUSAL_REMOVE_WINDOW_MS = 30 * 60 * 1000;
const REFUSED_AGAIN_ERROR = 'Refused again after an automatic move; click Move now to retry';
const RUNNER_STOPPED_ERROR = 'The sequencer runner was stopped to move it; its next run starts on the current Claude account';
const COMPOSER_NOT_READY_ERROR = 'Moved to the current Claude account, but its composer did not appear; send the message again';
/** D-3: the refused turn's message is already in the resumed history, so it is not pasted again. */
export const REFUSAL_REDRIVE_MESSAGE =
  'This session was still on your previous Claude account, so its last turn was refused. It now runs on the current account. Continue from where you left off.';

export interface UseMoveDeps extends MoveDeps {
  /** PAN-6224's readiness gate: wait for the restarted conversation's composer before anything is typed. */
  waitForConversationComposer: (key: string) => Promise<boolean>;
  /** Delivers the D-3 re-drive note to a moved conversation. */
  deliverToConversation: (conv: LegacyConversation, message: string) => Promise<boolean>;
}

const defaultUseMoveDeps: UseMoveDeps = {
  ...defaultMoveDeps,
  waitForConversationComposer: async (key) => {
    const { waitForClaudeResumeSurface } = await import('../../../lib/overdeck/claude-readiness.js');
    try {
      return (await waitForClaudeResumeSurface(key)).kind === 'composer';
    } catch {
      return false; // the harness exited while resuming
    }
  },
  deliverToConversation: async (conv, message) => {
    const { deliverAgentMessage } = await import('../../../lib/agents/delivery.js');
    const { resolveConversationDeliveryMethod } = await import('../../../lib/overdeck/conversation-delivery.js');
    const delivery = await deliverAgentMessage(conv.tmuxSession, message, 'claude-account-refusal-redrive', resolveConversationDeliveryMethod(conv));
    return delivery.ok;
  },
};

const refusalMovedAt = new Map<string, number>();
let refusalTimer: ReturnType<typeof setInterval> | null = null;
let refusalTickRunning = false;

/** Waits for a running move to finish, until `deadline`. False on timeout. */
async function waitForMoveLock(deadline: number): Promise<boolean> {
  while (moveRunning) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); });
    await Promise.race([currentMove?.then(() => undefined, () => undefined) ?? Promise.resolve(), timeout]);
    clearTimeout(timer);
  }
  return true;
}

/**
 * `moveStrandedSessions([key])` once no other move runs. Two waiters released
 * by the same finished move race for the lock; the loser waits again. Null
 * when the lock stayed taken for `USE_MOVE_LOCK_WAIT_MS`.
 */
async function moveWhenLockFree(key: string, deps: UseMoveDeps): Promise<MoveStrandedResult | null> {
  const deadline = Date.now() + USE_MOVE_LOCK_WAIT_MS;
  for (;;) {
    if (!(await waitForMoveLock(deadline))) return null;
    try {
      return await moveStrandedSessions([key], deps);
    } catch (error) {
      if (!(error instanceof MoveAlreadyRunningError)) throw error;
    }
  }
}

/**
 * Moves one stranded session because something is about to use it (PAN-6360
 * D-2), through `moveStrandedSessions([key])`. A busy row is never
 * interrupted (FR-5). A moved conversation must show its composer before the
 * caller types into it (FR-4a).
 */
export async function moveStrandedSessionForUse(
  key: string,
  trigger: StrandedUseTrigger,
  overrides: Partial<UseMoveDeps> = {},
): Promise<StrandedUseOutcome> {
  const deps: UseMoveDeps = { ...defaultUseMoveDeps, ...overrides };
  const row = (await listStrandedSessions(deps)).sessions.find((session) => session.key === key);
  if (!row) return { outcome: 'not-stranded' };
  if (row.busy) return { outcome: 'busy' };
  const result = await moveWhenLockFree(key, deps);
  if (!result) {
    console.warn(`[claude-account-sessions] ${key}: another move ran for 30 s; ${trigger} goes ahead without moving`);
    return { outcome: 'skipped' };
  }
  const failure = result.failed.find((entry) => entry.key === key);
  if (failure) return { outcome: 'failed', error: failure.error };
  if (result.busy.includes(key)) return { outcome: 'busy' };
  if (!result.moved.includes(key)) return { outcome: 'not-stranded' };
  console.log(`[claude-account-sessions] ${key}: moved to the current Claude account on ${trigger}`);
  if (row.kind === 'runner') return { outcome: 'failed', error: RUNNER_STOPPED_ERROR };
  if (row.kind === 'conversation' && !(await deps.waitForConversationComposer(key))) {
    return { outcome: 'failed', error: COMPOSER_NOT_READY_ERROR };
  }
  return { outcome: 'moved' };
}

/**
 * FR-4: one refusal-watcher pass. A live `refused` row with no failure gets a
 * use move; a moved conversation gets the D-3 re-drive note (an agent is
 * re-driven by resumeAgent's own continue prompt, a runner restarts on its
 * next trigger). A key refused again within 30 minutes of an automatic move
 * becomes a failure instead of moving in a loop.
 */
export async function runRefusalTick(overrides: Partial<UseMoveDeps> = {}): Promise<void> {
  if (refusalTickRunning) return;
  refusalTickRunning = true;
  try {
    const deps: UseMoveDeps = { ...defaultUseMoveDeps, ...overrides };
    const status = await listStrandedSessions(deps);
    const now = Date.now();
    for (const [key, at] of refusalMovedAt) if (now - at > REFUSAL_REMOVE_WINDOW_MS) refusalMovedAt.delete(key);
    for (const row of status.sessions) {
      if (row.reason !== 'refused' || !row.live || row.lastError) continue;
      if (refusalMovedAt.has(row.key)) {
        recordStrandedMoveFailure(row.key, { kind: row.kind, label: row.label, issueId: row.issueId, error: REFUSED_AGAIN_ERROR });
        invalidateStrandedSessionsCache();
        continue;
      }
      const outcome = await moveStrandedSessionForUse(row.key, 'refusal', deps);
      if (outcome.outcome === 'failed') console.warn(`[claude-account-sessions] ${row.key}: refusal move did not finish: ${outcome.error}`);
      if (outcome.outcome !== 'moved') continue;
      refusalMovedAt.set(row.key, Date.now());
      if (row.kind !== 'conversation') continue;
      const conv = deps.listConversations().find((c) => c.tmuxSession === row.key);
      if (!conv || !(await deps.deliverToConversation(conv, REFUSAL_REDRIVE_MESSAGE))) {
        console.warn(`[claude-account-sessions] ${row.key}: moved after a refusal, but the re-drive note was not delivered`);
      }
    }
  } catch (error) {
    console.warn(`[claude-account-sessions] refusal tick failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    refusalTickRunning = false;
  }
}

/** Primary dashboard only: registers the in-process mover and starts the 15 s refusal watcher. */
export function startClaudeAccountUseTriggers(): void {
  registerStrandedSessionMover((key, trigger) => moveStrandedSessionForUse(key, trigger, queueDepsOverride ?? {}));
  if (refusalTimer) return;
  refusalTimer = setInterval(() => { void runRefusalTick(queueDepsOverride ?? {}); }, REFUSAL_TICK_MS);
  refusalTimer.unref?.();
}
