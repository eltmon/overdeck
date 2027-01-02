/**
 * Pure, dependency-light reads of on-disk agent state
 * (`~/.overdeck/agents/<id>/state.json`), plus the `AgentState` type itself.
 *
 * Split out of agent-state.ts (PAN-3917 circular-deps fixup, lint:circular).
 * agent-state.ts's WRITE side imports
 * `registry/feature-registry-population.ts`, which chains through
 * `memory/providers/*` → `costs/events.ts` → `overdeck/cost-sync.ts` →
 * `agents/tier-metrics.ts` → `agents/delivery.ts` → `agents.ts` — a cycle
 * that was already accepted debt before this split. Two new call sites
 * introduced by the PAN-3917 cut (`terminal-backends/tmux.ts` computing pane
 * tokens, `agents/queries.ts` after its old `overdeck/agent-state-sync.ts`
 * target was deleted) only need a READ, but importing all of agent-state.ts
 * for one would pull in that whole write-side chain and close a *new* cycle
 * back to whichever module imported them. This leaf has no path back into
 * that chain, so importing it cannot cycle.
 *
 * agent-state.ts re-exports everything here, so its many existing consumers
 * are unaffected — this is a structural split, not an API change.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { readdir, readFile, stat } from 'fs/promises';
import { join } from 'path';
import { isEffortLevel, type EffortLevel, type EffortSource } from '@overdeck/contracts';
import type { RuntimeName } from '../runtimes/types.js';
import type { TerminalBackendName } from '../terminal-backends/types.js';
import { withConcurrencyLimit } from '../concurrency.js';
import { getOverdeckHome } from '../paths.js';
import { createAgentStateChangeReader } from './agent-state-changes.js';
import { normalizeAgentId } from './identity.js';
import { isRole, type Role } from './role.js';

/**
 * Why an agent transitioned to `stopped` (PAN-3324).
 *
 * `'operator'` means a human asked for the stop — `pan kill`, `pan pause`, a
 * dashboard stop/pause action, or an explicit flywheel stop/pause/abort. Only
 * that cause sets `stoppedByUser`, and therefore only that cause engages the
 * operator-stop gate that suppresses autonomous re-drive.
 *
 * `'system'` covers every machinery-initiated stop: memory shedding, health
 * force-kills, stalled-review-parent reaping, corruption recovery, close-out,
 * and reconciliation of a process the OOM killer already took. These stops are
 * transient resource or liveness events, so autonomous recovery must stay
 * eligible. It is the default precisely so a caller that omits the cause can
 * never accidentally manufacture a permanent stall.
 */
export type AgentStopCause = 'operator' | 'system';

export interface AgentState {
  id: string;
  issueId: string;
  workspace: string;
  /**
   * The projects/workspaces registry row this agent belongs to (PAN-1990
   * AC-1/FR-4). Resolved from `issueId` at spawn time when not set
   * explicitly — undefined only when no workspace row exists for the issue
   * yet.
   */
  workspaceId?: string;
  /** Coding-agent harness this agent runs under (PAN-636). */
  harness?: RuntimeName;
  /** Unified role primitive (PAN-1048). */
  role: Role;
  /** Parent work agent that owns a swarm's gated orchestration loop. */
  foreman?: boolean;
  model: string;
  /**
   * The exact spawn key fed to the weighted-distribution model picker at spawn
   * (`${role}:${issueId}`), persisted so the dashboard MODEL inspector (PAN-2053)
   * can show the faithful FNV-1a derivation without re-guessing the key's form.
   * Undefined for scalar-role agents and for agents spawned before PAN-2053.
   */
  modelSpawnKey?: string;
  /**
   * Effort the current session launched with (PAN-4253), already clamped to
   * its model and harness. Relaunch paths re-apply it via
   * resolveRelaunchEffort (relaunch-effort.ts). Undefined on legacy state.
   */
  effort?: EffortLevel;
  /** Precedence layer that produced {@link AgentState.effort}. */
  effortSource?: EffortSource;
  status: 'starting' | 'running' | 'stopped' | 'error';
  startedAt: string;
  lastActivity?: string;
  lastResumeAt?: string;
  /**
   * PAN-6068: when the current launch began, stamped by the save doors every
   * time a row enters `starting` (a spawn, a resume, a restart). `startedAt`
   * is the first spawn and `lastResumeAt` is set only once a resume succeeds,
   * so neither dates a relaunch that is still in progress.
   */
  launchStartedAt?: string;
  /**
   * Tri-state kickoff delivery signal for work-agent lifecycle monitoring:
   * undefined = legacy/pre-feature agent or non-applicable role;
   * false = spawned but kickoff delivery not yet confirmed;
   * true = kickoff delivery confirmed.
   */
  kickoffDelivered?: boolean;
  stoppedAt?: string;
  /** True when the agent was stopped with `cause: 'operator'` — `pan kill`,
   *  `pan pause`, or a dashboard stop/pause action. Cleared on resume. Read by
   *  deacon's autoResumeStoppedWorkAgents to distinguish a deliberate operator
   *  stop from a crash/orphan. PAN-3324: machinery-initiated stops (memory
   *  shedding, health force-kills, stalled-parent reaping, OOM reconciliation)
   *  pass `cause: 'system'` and must never set this — doing so latches the
   *  operator-stop gate and permanently suppresses autonomous recovery. */
  stoppedByUser?: boolean;
  stoppedByPause?: boolean;
  paused?: boolean;
  pausedReason?: string;
  pausedAt?: string;
  /**
   * PAN-3911: `'operator'` when the operator set this pause (`pan pause`, the
   * dashboard Pause button). Machine pauses (memory shed, post-merge, Fly
   * migration, escalations, scheduler yields) leave it unset, so only an
   * operator pause of the issue's work agent reads as an issue pause
   * (`getIssuePause`). Cleared with the pause.
   */
  pausedBy?: 'operator';
  /**
   * PAN-3911: review and test agents of this issue that the operator's issue
   * pause stopped. `pan unpause` reads it to re-request the review (or re-run
   * the tests) through the normal dispatch door. Cleared with the pause.
   */
  pauseStoppedAgents?: string[];
  /**
   * PAN-2507: true when this work agent was paused by the preemptive scheduler
   * (yielded to free capacity for an advancing dispatch), as distinct from an
   * operator pause. Reuses `paused: true` so every existing no-resume gate
   * protects the yielded agent; this flag lets the deacon resume yielded agents
   * oldest-first and lets `pan unpause` self-clear the yield attribution.
   */
  yieldedByScheduler?: boolean;
  /** PAN-2507: ISO timestamp of the yield (oldest-first resume ordering). */
  yieldedAt?: string;
  /**
   * PAN-2507: ISO timestamp of the most recent resume-from-yield. Enforces the
   * re-yield cooldown (an agent just resumed from a yield may not be re-yielded
   * until `yield_cooldown_secs` elapse). Survives unpause (it is a cooldown
   * tracker, not a pause field).
   */
  lastYieldResumeAt?: string;
  troubled?: boolean;
  troubledAt?: string;
  consecutiveFailures?: number;
  firstFailureInRunAt?: string;
  lastFailureAt?: string;
  lastFailureReason?: string;
  lastFailureNextRetryAt?: string;
  branch?: string; // Git branch name for this agent
  costSoFar?: number;
  sessionId?: string; // For resuming sessions after handoff

  // Work type system (PAN-118). 'retained-transcripts' is the tombstone phase
  // (PAN-3465): removeAgent keeps the row for transcript linkage after the
  // state dir is retired — such rows are not live agents.
  phase?: 'exploration' | 'implementation' | 'testing' | 'documentation' | 'review-response' | 'planning' | 'synthesis' | 'retained-transcripts';
  workType?: string; // Current work type ID

  /**
   * Whether this work agent was launched with the experimental Claude Code
   * Channels prompt-delivery path enabled. Set at launch time after the
   * eligibility check; never mutated after. Read by deliverAgentMessage to
   * decide whether to attempt the bridge socket before falling back to
   * sendKeys. Absent or false means tmux-only delivery (current default).
   */
  channelsEnabled?: boolean;
  /** True when this work agent was launched through the PTY supervisor wrapper. */
  supervisorEnabled?: boolean;
  /**
   * Terminal backend the agent's pane lives on, and the backend-native pane
   * handle, written as soon as the pane exists (PAN-3917 W12). A spawn that
   * fails AFTER the pane is created must still be addressable — without these
   * a later stop has nothing to close, and a failed launch left `starting` with
   * no record of where its pane was.
   */
  backend?: TerminalBackendName;
  paneId?: string;
  /**
   * Backend-native terminal handle of that pane (Herdr `term_…`). Herdr's
   * `terminal attach` takes it for every agent, including pane-bound harnesses
   * that have no Herdr agent record (PAN-3928). Absent on pre-PAN-3928 agents.
   */
  terminalId?: string;
  /**
   * Delivery method for agent messages. 'auto' tries supervisor, then
   * tmux; explicit socket methods are strict (throw on failure); 'tmux'
   * bypasses socket transports entirely.
   */
  deliveryMethod?: 'auto' | 'supervisor' | 'tmux';

  /**
   * Short HEAD sha (8 chars) of the workspace at the moment this role run was
   * spawned. Used by the reactive scheduler's activeRoleRunExists() to detect a
   * stale/zombie role session: if the workspace HEAD has advanced past this
   * marker, the existing session ran against old code and must not block a
   * fresh re-dispatch for the new HEAD. Set for non-work roles in spawnRun.
   */
  roleRunHead?: string;

  /** Flywheel run that spawned this agent, if any. Absent for operator-started agents (PAN-1812). */
  flywheelRunId?: string;
  /** Origin token identifying the command or autonomous path that started this agent. */
  startedBy?: string;

  /** True when a planning session was launched with `pan plan --auto`. */
  auto?: boolean;

  /** Review-convoy metadata for server-side reviewer lifecycle monitoring. */
  reviewSubRole?: string;
  reviewRunId?: string;
  reviewOutputPath?: string;
  reviewSynthesisAgentId?: string;
  reviewDeadlineAt?: string;
  /** PAN-4433: when the reviewer was last dispatched (spawned or warm-resumed), taken before the call. */
  reviewDispatchedAt?: string;
  /**
   * #3853: the operator asked for the review parent's current run (a forced
   * re-review). Rewritten on every dispatch, so an automatic cycle clears it.
   */
  reviewOperatorRequested?: boolean;
  reviewMonitorSignaled?: 'ready' | 'failed' | 'timeout';
  /** Number of times Deacon has respawned this convoy reviewer (PAN-1806). */
  reviewRetryAttempt?: number;
  /** Path to the run's context manifest, used by missing-reviewer recovery. */
  reviewContextManifestPath?: string;
  hostOverride?: boolean;

  /** Inspect sub-role for inspect-* agents (PAN-1834). */
  inspectSubRole?: string;

  /** Registered swarm slot index for per-item work agents. */
  slotIndex?: number;
  /** xBRIEF item id explicitly assigned to this registered swarm slot. */
  slotItemId?: string;
  /** Conversation or agent that spawned this worker (PAN-3920). */
  parentId?: string;
}

/**
 * The one answer to "did the operator set this pause?" (PAN-3911): a pause
 * written by `pan pause` or the dashboard Pause button, which stamp
 * `pausedBy: 'operator'`. Machine pauses (memory shed, post-merge, Fly
 * migration, escalations) and scheduler yields never stamp it, and a machine
 * pause written over an operator pause keeps it. `getIssuePause` and the
 * feedback ladder's `classifyPause` both read this.
 */
export function isOperatorPause(state: Pick<AgentState, 'paused' | 'pausedBy'>): boolean {
  return state.paused === true && state.pausedBy === 'operator';
}

/**
 * PAN-6068: the command that launches an issue agent fresh when there is no
 * session to resume: `pan start` for a work agent, `pan plan` for a planning
 * agent. Null for any other role, whose launch belongs to its pipeline step.
 */
export function freshLaunchCommand(state: Pick<AgentState, 'role' | 'issueId'>): string | null {
  if (!state.issueId) return null;
  if (state.role === 'work') return `pan start ${state.issueId}`;
  if (state.role === 'plan') return `pan plan ${state.issueId}`;
  return null;
}

/**
 * PAN-5702 (F-15): an agent id is one directory name under `agents/`. Route params arrive
 * URL-decoded, so `..%2F` would otherwise walk out of it; refuse path separators, NUL, `.` and `..`.
 */
export function assertSafeAgentId(agentId: string): string {
  if (!agentId || agentId === '.' || agentId === '..' || /[/\\\0]/.test(agentId)) {
    throw new Error(`Invalid agent id: ${JSON.stringify(agentId)}`);
  }
  return agentId;
}

export function getAgentDir(agentId: string): string {
  return join(getOverdeckHome(), 'agents', assertSafeAgentId(agentId));
}

export function getAgentStateFilePath(agentId: string): string {
  return join(getOverdeckHome(), 'agents', assertSafeAgentId(agentId), 'state.json');
}

/** PAN-8474: older state can hold `channels`, a transport that is gone; it means `auto`. */
export function storedDeliveryMethod<T extends string | null | undefined>(method: T): Exclude<T, 'channels'> | 'auto' {
  return method === 'channels' ? 'auto' : method as Exclude<T, 'channels'>;
}

export function cleanAgentState(raw: AgentState): AgentState {
  return {
    id: raw.id,
    issueId: raw.issueId,
    workspace: raw.workspace,
    harness: raw.harness,
    role: raw.role,
    model: raw.model,
    effort: isEffortLevel(raw.effort) ? raw.effort : undefined,
    effortSource: isEffortLevel(raw.effort) ? raw.effortSource : undefined,
    status: raw.status,
    startedAt: raw.startedAt,
    lastActivity: raw.lastActivity,
    lastResumeAt: raw.lastResumeAt,
    launchStartedAt: raw.launchStartedAt,
    kickoffDelivered: raw.kickoffDelivered,
    stoppedAt: raw.stoppedAt,
    stoppedByUser: raw.stoppedByUser,
    stoppedByPause: raw.stoppedByPause,
    paused: raw.paused,
    pausedReason: raw.pausedReason,
    pausedAt: raw.pausedAt,
    pausedBy: raw.pausedBy,
    pauseStoppedAgents: raw.pauseStoppedAgents,
    yieldedByScheduler: raw.yieldedByScheduler,
    yieldedAt: raw.yieldedAt,
    lastYieldResumeAt: raw.lastYieldResumeAt,
    troubled: raw.troubled,
    troubledAt: raw.troubledAt,
    consecutiveFailures: raw.consecutiveFailures,
    firstFailureInRunAt: raw.firstFailureInRunAt,
    lastFailureAt: raw.lastFailureAt,
    lastFailureReason: raw.lastFailureReason,
    lastFailureNextRetryAt: raw.lastFailureNextRetryAt,
    branch: raw.branch,
    costSoFar: raw.costSoFar,
    sessionId: raw.sessionId,
    roleRunHead: raw.roleRunHead,
    flywheelRunId: raw.flywheelRunId,
    startedBy: raw.startedBy,
    channelsEnabled: raw.channelsEnabled,
    supervisorEnabled: raw.supervisorEnabled,
    backend: raw.backend,
    paneId: raw.paneId,
    terminalId: raw.terminalId,
    deliveryMethod: storedDeliveryMethod(raw.deliveryMethod),
    reviewSubRole: raw.reviewSubRole,
    reviewRunId: raw.reviewRunId,
    reviewOutputPath: raw.reviewOutputPath,
    reviewSynthesisAgentId: raw.reviewSynthesisAgentId,
    reviewDeadlineAt: raw.reviewDeadlineAt,
    reviewDispatchedAt: raw.reviewDispatchedAt,
    reviewOperatorRequested: raw.reviewOperatorRequested,
    reviewMonitorSignaled: raw.reviewMonitorSignaled,
    reviewRetryAttempt: raw.reviewRetryAttempt,
    reviewContextManifestPath: raw.reviewContextManifestPath,
    hostOverride: raw.hostOverride,
    inspectSubRole: raw.inspectSubRole,
    slotIndex: raw.slotIndex,
    slotItemId: raw.slotItemId,
    parentId: raw.parentId,
  };
}

function parseAgentState(content: string, normalizedId: string): AgentState | null {
  try {
    const state = JSON.parse(content) as Partial<AgentState>;
    if (!isRole(state.role)) {
      // Roleless states are invisible to getAgentStateSync; cleanup is handled
      // by warnOnBareNumericIssueIds / dropLegacyAgentStatesMissingRoleAsync.
      return null;
    }
    if (!state.id) state.id = normalizedId;
    return cleanAgentState(state as AgentState);
  } catch {
    return null;
  }
}

/**
 * Read one agent's `state.json`. Returns null when the file is absent, unparsable, or
 * roleless; throws only when reading an existing file fails (e.g. EACCES).
 */
export function getAgentState(agentId: string): AgentState | null {
  const normalizedId = normalizeAgentId(agentId);
  const stateFile = getAgentStateFilePath(normalizedId);
  if (!existsSync(stateFile)) return null;
  return parseAgentState(readFileSync(stateFile, 'utf8'), normalizedId);
}

// PAN-7379: `agents/` holds thousands of folders, nearly all of ended agents, and the lists run many times a minute. Each
// parsed state.json is kept, and a list asks the disk only about these: a file that a writer left a note about
// (agent-state-changes.ts), one never asked about, and one whose agent is not stopped. The dashboard's full look
// (agent-state-full-look.ts) finds the changes that left no note. Reads run at most 16 at a time.
const AGENT_STATE_READ_CONCURRENCY = 16;
interface CachedStateFile { mtimeMs: number; size: number; state: AgentState | null }
/** By path of the state file; a folder without one has no entry. */
const stateFileCache = new Map<string, CachedStateFile>();
/** Files asked about since the notes were last complete, also those that do not exist. */
const askedFiles = new Set<string>();
/**
 * Lists run at the same time, and a slow answer can arrive after a newer one. So notes, questions and answers have their place in
 * one order: an answer never replaces one whose question is newer, and it settles only the notes taken before its question.
 */
let clock = 0;
/** Files to read again, with the time their last note was taken. */
const dueFiles = new Map<string, number>();
/** When the question of the kept answer was asked, also for the answer "no file". */
const keptSince = new Map<string, number>();
/** Questions asked before this do not count: notes of that time may be missing. */
let notesIncompleteAt = 0;
let readChanges = createAgentStateChangeReader();
/** Folder name to path of its state file, and when the names were asked for. */
let agentFolders: { dir: string; mtimeMs: number; askedAt: number; files: Map<string, string> } | null = null;
/** Names asked for before this may lack a folder. */
let foldersIncompleteAt = 0;

/** Test seam: forget cached directory listings, notes and parsed state files. */
export function _resetAgentStateReadCacheForTests(): void {
  for (const known of [stateFileCache, askedFiles, dueFiles, keptSince]) known.clear();
  readChanges = createAgentStateChangeReader();
  agentFolders = null;
}

const agentsDir = (): string => join(getOverdeckHome(), 'agents');

function takeNotes(): void {
  const noted = readChanges();
  if (noted === 'all') {
    askedFiles.clear();
    notesIncompleteAt = ++clock;
    return;
  }
  for (const id of noted) {
    let file: string;
    try { file = getAgentStateFilePath(normalizeAgentId(id)); } catch { continue; } // unsafe id
    dueFiles.set(file, ++clock);
    // A folder made in the same instant as the last listing does not change the time of `agents/`.
    if (!agentFolders?.files.has(id)) foldersIncompleteAt = ++clock;
  }
}

/** The kept names, while the folder has the same time and nothing speaks against them. */
function keptFolders(dir: string, mtimeMs: number): Map<string, string> | null {
  return agentFolders?.dir === dir && agentFolders.mtimeMs === mtimeMs && agentFolders.askedAt > foldersIncompleteAt ? agentFolders.files : null;
}

function keepFolders(dir: string, mtimeMs: number, names: readonly string[], askedAt: number): Map<string, string> {
  if (agentFolders?.dir === dir && agentFolders.askedAt > askedAt) return agentFolders.files;
  const files = new Map<string, string>();
  for (const name of names) {
    // getAgentStateFilePath throws on an unsafe id (assertSafeAgentId), so a bad dir name is skipped.
    try { files.set(name, getAgentStateFilePath(normalizeAgentId(name))); } catch { /* unsafe name */ }
  }
  const live = new Set(files.values());
  const before = new Set(agentFolders?.files.values());
  for (const known of [stateFileCache, askedFiles, dueFiles, keptSince]) for (const file of known.keys()) if (!live.has(file)) known.delete(file);
  // An answer about a folder of the same name that is gone since does not count for the new one.
  for (const file of live) if (!before.has(file)) askedFiles.delete(file);
  agentFolders = { dir, mtimeMs, askedAt, files };
  return files;
}

function mustAsk(file: string): boolean {
  if (dueFiles.has(file) || !askedFiles.has(file)) return true;
  const cached = stateFileCache.get(file);
  return cached !== undefined && cached.state?.status !== 'stopped';
}

function isKept(file: string, info: { mtimeMs: number; size: number }): boolean {
  const cached = stateFileCache.get(file);
  return cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size;
}

/** Takes over an answer. It is dropped when a newer question is answered already: whatever was written after that one left a note. */
function keepAnswer(file: string, askedAt: number, answer: CachedStateFile | 'same' | 'missing' | 'failed'): void {
  if ((keptSince.get(file) ?? 0) > askedAt) return;
  keptSince.set(file, askedAt);
  if (typeof answer === 'object') stateFileCache.set(file, answer);
  else if (answer !== 'same') stateFileCache.delete(file);
  if (answer === 'failed') {
    askedFiles.delete(file); // asked again by the next list
    return;
  }
  if (askedAt > notesIncompleteAt) askedFiles.add(file);
  if ((dueFiles.get(file) ?? Infinity) < askedAt) dueFiles.delete(file);
}

function copiesOf(files: Iterable<string>): AgentState[] {
  const states: AgentState[] = [];
  for (const file of files) {
    const state = stateFileCache.get(file)?.state;
    // A copy: the cache keeps its own object.
    if (state) states.push({ ...state });
  }
  return states;
}

/**
 * Every agent's state, from each `~/.overdeck/agents/<id>/state.json`
 * (PAN-3917: the SQLite mirror is gone — the per-agent JSON file is the only
 * copy). Roleless/unparsable entries are skipped, matching getAgentStateSync.
 * It shares the kept files with {@link listAgentStatesAsync}.
 */
export function listAgentStatesSync(): AgentState[] {
  takeNotes();
  // Resolved at each call: a scan taken after OVERDECK_HOME changes must not see the wrong (or no) directory.
  const dir = agentsDir();
  let files: Map<string, string>;
  try {
    const askedAt = ++clock;
    const { mtimeMs } = statSync(dir);
    files = keptFolders(dir, mtimeMs) ?? keepFolders(dir, mtimeMs, readdirSync(dir), askedAt);
  } catch {
    return [];
  }
  for (const [name, file] of files) {
    if (!mustAsk(file)) continue;
    const askedAt = ++clock;
    const info = statSync(file, { throwIfNoEntry: false });
    // A noted file is read also when its time and size are the same.
    if (!info) keepAnswer(file, askedAt, 'missing');
    else if (!dueFiles.has(file) && isKept(file, info)) keepAnswer(file, askedAt, 'same');
    else keepAnswer(file, askedAt, { mtimeMs: info.mtimeMs, size: info.size, state: parseAgentState(readFileSync(file, 'utf8'), normalizeAgentId(name)) });
  }
  return copiesOf(files.values());
}

async function readAgentFolders(): Promise<Map<string, string> | null> {
  const dir = agentsDir();
  try {
    const askedAt = ++clock;
    const { mtimeMs } = await stat(dir);
    return keptFolders(dir, mtimeMs) ?? keepFolders(dir, mtimeMs, await readdir(dir), askedAt);
  } catch {
    agentFolders = null;
    return null;
  }
}

/**
 * Async form of {@link listAgentStatesSync} for request paths (PAN-3920).
 * `skip` drops directory names before any read (e.g. `conv-*`), and a
 * `state.json` removed mid-scan (agent GC) is skipped rather than thrown.
 *
 * Each returned state is a shallow copy: top-level fields may be changed, but nested objects are
 * shared with the cache and must not be mutated.
 */
export async function listAgentStatesAsync(options: { skip?: (name: string) => boolean } = {}): Promise<AgentState[]> {
  takeNotes();
  const folders = await readAgentFolders();
  if (!folders) return [];
  const wanted = options.skip ? [...folders].filter(([name]) => !options.skip!(name)) : [...folders];
  await withConcurrencyLimit(wanted.filter(([, file]) => mustAsk(file)).map(([name, file]) => async (): Promise<void> => {
    const askedAt = ++clock;
    const noted = dueFiles.has(file);
    try {
      const info = await stat(file);
      // A noted file is read also when its time and size are the same.
      if (!noted && isKept(file, info)) return keepAnswer(file, askedAt, 'same');
      const state = parseAgentState(await readFile(file, 'utf8'), normalizeAgentId(name));
      keepAnswer(file, askedAt, { mtimeMs: info.mtimeMs, size: info.size, state });
    } catch (error) {
      keepAnswer(file, askedAt, (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'failed');
    }
  }), AGENT_STATE_READ_CONCURRENCY);
  return copiesOf(wanted.map(([, file]) => file));
}

/** For the full look: a file that differs from the kept one is read again by the next list. */
export async function recheckAgentStateFiles(names: readonly string[]): Promise<void> {
  await withConcurrencyLimit(names.map((name) => async (): Promise<void> => {
    if (!agentFolders) return;
    const file = agentFolders.files.get(name);
    if (!file) {
      foldersIncompleteAt = ++clock;
      return;
    }
    const info = await stat(file).catch(() => null);
    // Only marked, never taken over: the next list asks for itself.
    if (askedFiles.has(file) && (info ? !isKept(file, info) : stateFileCache.has(file))) dueFiles.set(file, ++clock);
  }), AGENT_STATE_READ_CONCURRENCY);
}
