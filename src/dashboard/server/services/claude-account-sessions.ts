/**
 * PAN-6352: live Claude Code panes that are blocked on an old sign-in, plus
 * previously failed moves. Blocked means that Claude Code refused the pane's
 * newest turn (PAN-8182 D-1); a pane that was only launched on another account
 * takes the new sign-in at its next request and is never listed. Nothing here
 * moves a session on a timer: a move starts from "Move now" or from the next
 * use of the session. See .pan/drafts/PAN-8182.md.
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
import { isRefusedSinceLaunch, readClaudeLaunchAccount, readTranscriptAccountEvidence, type ClaudeLaunchAccount, type TranscriptAccountEvidence } from '../../../lib/claude-account.js';
import { registerStrandedSessionMover, runInsideAccountMove, type StrandedUseOutcome, type StrandedUseTrigger } from '../../../lib/claude-account-use.js';
import { readClaudeSignInIdentity, type ClaudeSignInIdentity } from '../../../lib/claude-auth.js';
import { getAgentStateFilePath, listAgentStatesAsync, type AgentState } from '../../../lib/agents/agent-state-read.js';
import { resolveJsonlPath } from '../../../lib/agents/transcript-resolver.js';
import { isAgentConversationName, listConversations, type LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { sessionOwners } from '../../../lib/overdeck/conversation-clear-chain.js';
import { listLiveConversationSessions } from '../../../lib/overdeck/conversation-liveness.js';
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { listLiveAgentPanes } from '../../../lib/terminal-backends/inventory.js';
import { conversationRoute } from './plan-usage-affected.js';

export type StrandedKind = 'conversation' | 'work' | 'plan' | 'review' | 'test' | 'uat' | 'runner' | 'agent';

export type StrandedReason = 'refused' | 'move-failed';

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
  readonly lastError: string | null;
  readonly live: boolean;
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
  // PAN-1999: per-project sequencers match on role === 'sequencer'; this id covers the legacy global run.
  sequencerAgentId: async () => (await import('../../../lib/backlog/sequencer-agent.js')).LEGACY_SEQUENCER_AGENT_ID,
};

/** Written by a failed move; read here so a key that moved off the live inventory still shows its last failure. */
export interface StrandedFailureEntry {
  readonly kind: StrandedKind;
  readonly label: string;
  readonly issueId: string | null;
  readonly error: string;
}

const strandedFailures = new Map<string, StrandedFailureEntry>();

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

/** Test seam: clears the in-memory failure map, the 5 s cache, the registered mover, and a stuck move-running flag. */
export function resetClaudeAccountSessionsForTests(): void {
  strandedFailures.clear();
  cachedStatus = null;
  cachedAt = 0;
  inFlight = null;
  moveRunning = false;
  loadedPersistedMoves = false;
  useMoveDepsOverride = null;
  pendingPersist = Promise.resolve();
  currentMove = null;
  registerStrandedSessionMover(null);
}

let useMoveDepsOverride: Partial<UseMoveDeps> | null = null;

/** Test seam: the deps of the registered use mover, which has no caller to pass deps through. */
export function setStrandedMoveDepsForTests(deps: Partial<UseMoveDeps> | null): void {
  useMoveDepsOverride = deps;
}

const AGENT_KIND_ROLES: ReadonlySet<string> = new Set(['work', 'plan', 'review', 'test']);

function kindForAgent(agent: AgentState, sequencerAgentId: string): StrandedKind {
  if (agent.id === sequencerAgentId || agent.role === 'sequencer') return 'runner';
  if (AGENT_KIND_ROLES.has(agent.role)) return agent.role as StrandedKind;
  return 'agent';
}

async function strandedAgentRows(
  deps: StrandedDeps,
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
    if (!isRefusedSinceLaunch(path ? await deps.readTranscriptEvidence(path) : null, stamp)) continue;
    const kind = kindForAgent(agent, sequencerAgentId);
    const issueId = rowIssueId(kind, agent.issueId ?? null);
    rows.push({
      key: agent.id,
      kind,
      label: agent.issueId ?? agent.id,
      issueId,
      conversationId: issueId === null ? conversationIdFor(agent.id) : null,
      agentId: agent.id,
      reason: 'refused',
      lastError: strandedFailures.get(agent.id)?.error ?? null,
      live: true,
    });
  }
  return rows;
}

async function strandedConversationRows(
  deps: StrandedDeps,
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
    if (!isRefusedSinceLaunch(path ? await deps.readTranscriptEvidence(path) : null, stamp)) continue;
    rows.push({
      key: conv.tmuxSession,
      kind: 'conversation',
      label: conv.title ?? conv.name,
      issueId: conv.issueId,
      conversationId: conv.id,
      agentId: null,
      reason: 'refused',
      lastError: strandedFailures.get(conv.tmuxSession)?.error ?? null,
      live: true,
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
      lastError: entry.error,
      live: false,
    });
  }
  return rows;
}

async function computeStrandedSessions(overrides: Partial<StrandedDeps>): Promise<StrandedSessionsStatus> {
  const deps: StrandedDeps = { ...defaultDeps, ...overrides };
  const conversationIdFor = conversationIdLookup(deps);
  const checkedAt = new Date(deps.now()).toISOString();
  if (!(await deps.readSignIn())) {
    return { signedIn: false, sessions: moveFailedRows(new Set(), conversationIdFor), checkedAt, discoveryAvailable: true };
  }

  const [panes, convNames] = await Promise.all([deps.listLivePanes(), deps.listLiveConversationNames()]);
  const discoveryAvailable = panes !== null || convNames !== null;
  const liveNames = new Set<string>();
  for (const pane of panes ?? []) liveNames.add(pane.agentId);
  for (const name of convNames ?? []) liveNames.add(name);

  const [agentRows, conversationRows] = await Promise.all([
    strandedAgentRows(deps, liveNames, conversationIdFor),
    strandedConversationRows(deps, liveNames),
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
 * Live Claude Code panes refused for an old sign-in, plus failed-move rows.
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

// ─── Move one stranded session ────────────────────────────────────────────

export interface MoveStrandedResult {
  readonly moved: string[];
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
 * Moves the one session `key` onto the current sign-in with its row's existing
 * verb. A key not in the freshly recomputed list goes to `gone`. Never
 * delivers a message, a `pan tell`, or keystrokes to a stranded pane (FR-9) —
 * `resumeAgent`'s own continue prompt is the only input a relaunched pane
 * receives. No caller can name several sessions (PAN-8182 D-3).
 */
export async function moveStrandedSession(key: string, overrides: Partial<MoveDeps> = {}): Promise<MoveStrandedResult> {
  if (moveRunning) throw new MoveAlreadyRunningError();
  moveRunning = true;
  // PAN-6360: a delivery made inside a move (resumeAgent's continue prompt,
  // a conversation's resume notice) must never start a second move.
  const run = runInsideAccountMove(() => moveStrandedSessionLocked(key, overrides));
  currentMove = run;
  try {
    return await run;
  } finally {
    moveRunning = false;
    currentMove = null;
  }
}

async function moveStrandedSessionLocked(key: string, overrides: Partial<MoveDeps>): Promise<MoveStrandedResult> {
  const deps: MoveDeps = { ...defaultMoveDeps, ...overrides };
  const status = await listStrandedSessions(deps, { fresh: true });
  const row = status.sessions.find((session) => session.key === key);
  // Discovery unavailable (Herdr did not answer): the key's liveness is
  // unknown, not confirmed absent, so it is not reported gone.
  if (!row) return { moved: [], gone: status.discoveryAvailable ? [key] : [], failed: [] };

  let error: string | null;
  try {
    error = await moveRow(row, deps);
  } catch (caught) {
    // The default stopAgent's Effect.runPromise over FsError | TmuxError can reject outright.
    error = caught instanceof Error ? caught.message : String(caught);
  }
  if (error === null) clearStrandedMoveFailure(key);
  else recordStrandedMoveFailure(key, { kind: row.kind, label: row.label, issueId: row.issueId, error });

  invalidateStrandedSessionsCache();
  await pendingPersist;
  return error === null ? { moved: [key], gone: [], failed: [] } : { moved: [], gone: [], failed: [{ key, error }] };
}

/** Restarts, resumes or stops one row with its kind's existing verb. Null when it moved, else the error. */
async function moveRow(row: StrandedSession, deps: MoveDeps): Promise<string | null> {
  if (row.kind === 'conversation') {
    const conv = deps.listConversations().find((c) => c.tmuxSession === row.key);
    if (!conv) return 'Conversation no longer exists';
    const outcome = await deps.restartConversationSession(conv, { resolveSessionFile: deps.resolveConversationTranscriptPath });
    if (outcome !== 'restarted') return RESTART_FAILED_ERROR;
    await deps.sleep(10_000);
    return (await deps.conversationHarnessAlive(row.key)) ? null : RELAUNCH_EXITED_ERROR;
  }

  if (row.kind === 'runner') {
    const close = await deps.stopAgent(row.key);
    return close.outcome === 'failed' ? close.reason : null;
  }

  if (row.live) {
    const close = await deps.stopAgent(row.key);
    if (close.outcome === 'failed') return `Could not close the old pane: ${close.reason}`;
  }
  const resumed = await deps.resumeAgent(row.key);
  return resumed.success ? null : resumed.error ?? 'Resume failed';
}

// ─── Persistence of the failure map ─────────────────────────────────────────

/** `~/.overdeck/claude-account-moves.json` — the failure map. */
function claudeAccountMovesPath(): string {
  return join(getOverdeckHome(), 'claude-account-moves.json');
}

/**
 * Writes the failure map to disk: temp file plus rename, mode 0600. It carries
 * only kind/label/issueId/error — never a token, uuid or email.
 */
async function persistClaudeAccountMoves(): Promise<void> {
  const path = claudeAccountMovesPath();
  try {
    await mkdir(dirname(path), { recursive: true });
    const body = JSON.stringify({ failed: Object.fromEntries(strandedFailures) });
    const temp = `${path}.tmp-${process.pid}`;
    await writeFile(temp, body, { mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    console.warn(`[claude-account-sessions] could not persist move state: ${error instanceof Error ? error.message : String(error)}`);
  }
}

let loadedPersistedMoves = false;

/**
 * Loads the failure map once per process, on the first `listStrandedSessions`
 * call. A missing or unreadable file means an empty map — the in-memory state
 * is already empty at that point. A `queued` map in a file from before
 * PAN-8182 is ignored: moving those keys would restart healthy sessions.
 */
async function loadPersistedClaudeAccountMoves(): Promise<void> {
  if (loadedPersistedMoves) return;
  loadedPersistedMoves = true;
  try {
    const raw = await readFile(claudeAccountMovesPath(), 'utf-8');
    const parsed = JSON.parse(raw) as { failed?: Record<string, StrandedFailureEntry> };
    for (const [key, entry] of Object.entries(parsed.failed ?? {})) strandedFailures.set(key, entry);
  } catch {
    // Missing or unreadable: leave the map empty.
  }
}

// ─── PAN-6360: move a stranded session when it is next used ─────────────────

/** NFR-2: a use move waits this long for a running move, then lets the delivery go ahead unmoved. */
const USE_MOVE_LOCK_WAIT_MS = 30_000;
const RUNNER_STOPPED_ERROR = 'The sequencer runner was stopped to move it; its next run starts on the current Claude account';
const COMPOSER_NOT_READY_ERROR = 'Moved to the current Claude account, but its composer did not appear; send the message again';

export interface UseMoveDeps extends MoveDeps {
  /** PAN-6224's readiness gate: wait for the restarted conversation's composer before anything is typed. */
  waitForConversationComposer: (key: string) => Promise<boolean>;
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
};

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
 * `moveStrandedSession(key)` once no other move runs. Two waiters released
 * by the same finished move race for the lock; the loser waits again. Null
 * when the lock stayed taken for `USE_MOVE_LOCK_WAIT_MS`.
 */
async function moveWhenLockFree(key: string, deps: UseMoveDeps): Promise<MoveStrandedResult | null> {
  const deadline = Date.now() + USE_MOVE_LOCK_WAIT_MS;
  for (;;) {
    if (!(await waitForMoveLock(deadline))) return null;
    try {
      return await moveStrandedSession(key, deps);
    } catch (error) {
      if (!(error instanceof MoveAlreadyRunningError)) throw error;
    }
  }
}

/** Reads the one session `key`'s own refusal evidence, past the 5 s cached list. */
async function isRefusedNow(key: string, deps: StrandedDeps): Promise<boolean> {
  const conv = sessionOwners(deps.listConversations()).find((c) => c.tmuxSession === key && !isAgentConversationName(c.name));
  let path: string | null;
  if (conv) {
    path = await deps.resolveConversationTranscriptPath(conv);
  } else {
    const [agent] = await deps.listAgents({ skip: (name) => name !== key });
    path = agent ? await deps.resolveAgentTranscriptPath(agent.id, agent.workspace) : null;
  }
  return path !== null && isRefusedSinceLaunch(await deps.readTranscriptEvidence(path), await deps.readLaunchAccount(key));
}

/**
 * Moves one stranded session because something is about to use it (PAN-6360
 * D-2), through `moveStrandedSession(key)`. A moved conversation must show its
 * composer before the caller types into it (FR-4a). A session refused after the
 * cached list was read is still found: a miss re-reads that one session.
 */
export async function moveStrandedSessionForUse(
  key: string,
  trigger: StrandedUseTrigger,
  overrides: Partial<UseMoveDeps> = {},
): Promise<StrandedUseOutcome> {
  const deps: UseMoveDeps = { ...defaultUseMoveDeps, ...overrides };
  let row = (await listStrandedSessions(deps)).sessions.find((session) => session.key === key);
  if (!row && await isRefusedNow(key, deps)) {
    row = (await listStrandedSessions(deps, { fresh: true })).sessions.find((session) => session.key === key);
  }
  if (!row) return { outcome: 'not-stranded' };
  const result = await moveWhenLockFree(key, deps);
  if (!result) {
    console.warn(`[claude-account-sessions] ${key}: another move ran for 30 s; ${trigger} goes ahead without moving`);
    return { outcome: 'skipped' };
  }
  const failure = result.failed.find((entry) => entry.key === key);
  if (failure) return { outcome: 'failed', error: failure.error };
  if (!result.moved.includes(key)) return { outcome: 'not-stranded' };
  console.log(`[claude-account-sessions] ${key}: moved to the current Claude account on ${trigger}`);
  if (row.kind === 'runner') return { outcome: 'failed', error: RUNNER_STOPPED_ERROR };
  if (row.kind === 'conversation' && !(await deps.waitForConversationComposer(key))) {
    return { outcome: 'failed', error: COMPOSER_NOT_READY_ERROR };
  }
  return { outcome: 'moved' };
}

/** Primary dashboard only: registers the in-process mover. */
export function startClaudeAccountUseTriggers(): void {
  registerStrandedSessionMover((key, trigger) => moveStrandedSessionForUse(key, trigger, useMoveDepsOverride ?? {}));
}
