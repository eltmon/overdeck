/**
 * Terminal-backend restart recovery (PAN-5091).
 *
 * Overdeck sets Herdr's `resume_agents_on_restore = false` because Overdeck
 * owns resume, so a Herdr restart (a crash, an OOM stop, a service restart)
 * leaves every conversation stopped. This service turns that into one
 * Needs-you offer by default: relaunching dozens of harnesses at once into a
 * host that just ran out of memory can cause the same OOM again. Resuming by
 * itself when memory allows is not built yet.
 *
 * 1. **Lost.** When the backend's event stream ends (`backend-inventory.ts`
 *    `onBackendConnectionChange`), record the operator conversations (`conv-`
 *    sessions, owned by this machine) whose row is `active`, or ended within
 *    the last minute. The window covers a harness that died moments before the
 *    server went down, whose row the conversation lifecycle poll ended in
 *    between (on a unit still on `OOMPolicy=stop`, the kernel OOM-kills one pane
 *    process and then systemd stops the whole unit). The poll ends nothing
 *    while the backend is unreadable, so the rows still say which conversations
 *    were live. It also scans for work agents (`agent-*`, `role: 'work'`)
 *    whose transcript was written in the 10 minutes before the loss
 *    (PAN-5803, `restart-recovery/candidates.ts`); the incident exists while
 *    that scan runs, and the agents join the offer when it ends.
 * 2. **Restored.** When the stream is back on a fresh snapshot, keep only the
 *    recorded conversations whose harness the backend does not run now. A
 *    stream blip leaves every conversation live, so it offers nothing.
 * 3. **Offer.** Each read drops conversations that are live again, archived,
 *    paused (`pan pause`), held (a `--hold` handoff kickoff), settled, or
 *    stopped on purpose, and conversations and agents whose issue is known to
 *    be closed (PAN-7478; the dashboard's own issue rows say so, no tracker is
 *    asked). An interrupted conversation that only the idle sweep settled stays
 *    offered (PAN-7512): that sweep settles what nobody touched.
 *    Stopped on purpose is either a stop door in any process
 *    (`conversation-stop-marks.ts`, on the row) since a minute before the loss, or a row
 *    ended again after the offer first saw it ended (a stop from any process
 *    rewrites `ended_at`; settle records the first value). The list only
 *    shrinks: a conversation that dies days later is never offered as a
 *    restart casualty. A new loss starts a new incident: a fresh loss time and
 *    baselines, carrying over only the names still offered.
 * 4. **Resume all.** One conversation at a time through
 *    `handleConversationResume` (resume cause `system`, so the resume contract
 *    says the process ended unexpectedly and the harness takes a turn). Before
 *    each one it waits while the resource governor (`assessMemoryPressure`:
 *    MemAvailable, PSI and CPU saturation) is not admitting, or cannot answer,
 *    and it re-checks the skip rules. `conv-flywheel` resumes through
 *    `resumeFlywheel`, as `pan flywheel resume` does. Dismiss cancels a run
 *    before its next resume. A peer test server started with
 *    `OVERDECK_RESTART_RECOVERY_ADMIT_ALL=1` skips that wait (PAN-5836); a
 *    primary dashboard ignores the switch.
 *
 * 5. **Shutdown (PAN-5342).** `seedShutdownOffer` turns the sessions a safe
 *    shutdown's drain stopped into the same offer, settled at once, with cause
 *    `shutdown`: the mid-turn conversations, the Flywheel conversation idle or
 *    not (PAN-5671), plus every work agent. The open conversations it stopped
 *    between turns form a separate `idle` list (PAN-6884): Resume all leaves
 *    them out, and a selection that names them resumes them without the resume
 *    message, so no turn starts. Settled ones are only counted. The drain's
 *    own stops recorded stop marks, so the stopped-on-purpose mark rule is off
 *    for that cause; the `ended_at` baseline still drops a conversation the
 *    operator stops after the offer. Resume all then resumes conversations with
 *    resume cause `operator`, and afterwards each agent through `resumeAgent`,
 *    with the same pressure wait before each one.
 *
 * 6. **Unclean restart (PAN-5803).** At primary boot the run marker
 *    (`restart-recovery/run-marker.ts`, `<OVERDECK_HOME>/dashboard-run.json`)
 *    says how the previous dashboard run ended. After a host reboot, an OOM
 *    kill, a power loss or a SIGKILL (`host-rebooted`, `no-clean-exit`), and
 *    with no shutdown record (a shutdown seeds its own offer), the boot scans
 *    for conversations and work agents whose transcript was written in the
 *    10 minutes before the run ended (30 for `conv-flywheel`;
 *    `restart-recovery/candidates.ts`) and offers the ones not live now, with
 *    cause `reboot`. It resumes them with cause `system`, like a backend
 *    restart. Sessions a skip rule drops are listed as not listed. An unclean
 *    boot that finds nothing new keeps the saved offer, its loss time and so
 *    its incident, and asks again about what it found in it (PAN-7512). When the backend does not answer yet, the offer is saved
 *    unsettled and appears once it does (PAN-7052); `terminal-backend-boot.ts`
 *    starts a dead Herdr server.
 *
 * The offer (never the run) is saved to `<OVERDECK_HOME>/restart-recovery-offer.json`
 * on every change and loaded at primary boot (PAN-5803, D-8), so a dashboard
 * restart such as `pan reload` keeps it; a restart ends a run in progress and
 * its unstarted items stay offered. Dismiss deletes the file. The offer also
 * remembers which interrupted sessions a person answered for (**Later** or a
 * started Resume, PAN-7512), so no browser asks about them again; a session
 * that stops anew is asked about. The state is read by polling the GET route;
 * the service emits nothing. It runs in the primary dashboard
 * (main.ts). tmux hosts never fire the edges, because the tmux adapter has no
 * event stream. Agents resume with cause `operator` after a shutdown and
 * `system` after a backend restart or an unclean restart.
 */
import type {
  BackendRestartAgent,
  BackendRestartConversation,
  BackendRestartItemDetails,
  BackendRestartNotListed,
  BackendRestartPressure,
  BackendRestartRecoverySnapshot,
  BackendRestartResumeResult,
  BackendRestartStoppedCounts,
} from '@overdeck/contracts';

import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { readIssueStates } from '../../../lib/cloister/issue-state-index.js';
import { assessMemoryPressure, automaticResumeBand, readGovernorReserves, type MemoryPressureBand } from '../../../lib/cloister/memory-governor.js';
import { readHeldKickoff } from '../../../lib/overdeck/conversation-kickoff-store.js';
import { listLiveConversationSessions } from '../../../lib/overdeck/conversation-liveness.js';
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { handleConversationResume } from '../../../lib/overdeck/conversation-runtime.js';
import { conversationStoppedSince } from '../../../lib/overdeck/conversation-stop-marks.js';
import { getConversationByName, listConversations } from '../../../lib/overdeck/conversations.js';
import { decodeDoorResponse } from '../../../lib/overdeck/scheduled-message-delivery.js';
import { FLYWHEEL_CONVERSATION_SESSION } from '../../../lib/flywheel/constants.js';
import type { ResumeCause } from '../../../lib/resume-contract.js';
import { isShutdownDrainingSync, type ShutdownStoppedSession } from '../../../lib/shutdown/drain-record.js';
import { listLiveAgentIds } from '../../../lib/terminal-backends/inventory.js';
import { onBackendConnectionChange } from './backend-inventory.js';
import { readProcMemory } from './proc-memory.js';
import { answersWithout, wroteSince } from './restart-recovery/answers.js';
import { describeAgent, describeConversation, selectRestartCandidates, type RestartCandidates } from './restart-recovery/candidates.js';
import { loadOffer, saveOffer, type PersistedOffer } from './restart-recovery/offer-store.js';
import { startDashboardRunMarker, type PreviousRunVerdict } from './restart-recovery/run-marker.js';
import { settledConversationNames, sortStoppedSessions } from './restart-recovery/shutdown-stopped.js';

/** A row that ended this long before the loss still counts as live at the loss. */
export const RESTART_EXIT_WINDOW_MS = 60_000;
/** The loss-time agent scan counts activity up to this long after the loss (D-4). */
const LOSS_SCAN_SLACK_MS = 30_000;
/** How long Resume all waits before it asks the resource governor again. */
export const PRESSURE_WAIT_MS = 15_000;
/** The conversation fields this service reads. */
export interface RecoveryConversationRow {
  readonly name: string;
  readonly tmuxSession: string;
  readonly title: string | null;
  readonly status: 'active' | 'ended';
  readonly endedAt: string | null;
  readonly archivedAt: string | null;
  readonly origin?: 'local' | 'vault';
  readonly releasedTo?: string | null;
  readonly issueId?: string | null;
}

export interface BackendRestartRecoveryDeps {
  listConversations: () => readonly RecoveryConversationRow[];
  getConversation: (name: string) => RecoveryConversationRow | null;
  /** Session names whose harness runs now; null when the backend did not answer. */
  liveSessions: () => Promise<ReadonlySet<string> | null>;
  isPaused: (tmuxSession: string) => boolean;
  isHeld: (name: string) => boolean;
  stoppedSince: (name: string, sinceMs: number) => boolean;
  /** The names among these whose conversation is settled (PAN-6884); `exceptIdle` leaves out the idle sweep's. */
  settledNames: (names: readonly string[], options?: { exceptIdle?: boolean }) => ReadonlySet<string>;
  /** The upper-case ids among these whose issue is known to be closed (PAN-7478). Never asks a tracker. */
  closedIssues: (issueIds: readonly string[]) => Promise<ReadonlySet<string>>;
  pressureBand: () => Promise<MemoryPressureBand | 'unknown'>;
  /** `sendResumeMessage` false starts the session without the message that starts a turn. */
  resume: (name: string, resumeCause: ResumeCause, sendResumeMessage: boolean) => Promise<{ status: number; body: unknown }>;
  /** Agent ids whose pane runs now; null when the inventory could not be read. One read per pass. */
  liveAgentIds: () => Promise<ReadonlySet<string> | null>;
  hasAgentState: (agentId: string) => boolean;
  resumeAgent: (
    agentId: string,
    message: string | undefined,
    opts: { resumeCause: ResumeCause },
  ) => Promise<{ success: boolean; error?: string }>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Display facts for an offered conversation or agent (PAN-5803). */
  describeConversation: (name: string) => Promise<BackendRestartItemDetails>;
  describeAgent: (agentId: string) => Promise<BackendRestartItemDetails & { role?: string | null }>;
  /** A stateless memory reading for the snapshot; never steps the governor (D-11). */
  pressureNow: () => Promise<BackendRestartPressure | null>;
  /** The offer store (PAN-5803, D-8). */
  loadOffer: () => Promise<PersistedOffer | null>;
  saveOffer: (offer: PersistedOffer | null) => Promise<void>;
  /** Unclean-restart seeding (PAN-5803): the shutdown record, the run marker and the candidate scan. */
  isShutdownRecordPresent: () => boolean;
  startRunMarker: () => Promise<PreviousRunVerdict>;
  selectCandidates: (input: { endedAtMs: number; windowEndMs: number; kinds: ReadonlyArray<'conversation' | 'agent'> }) => Promise<RestartCandidates>;
}

/** Selection for a subset Resume all: an absent key selects none of that kind. */
export interface ResumeSelection {
  readonly conversations?: readonly string[];
  readonly agents?: readonly string[];
  /** Idle conversations a shutdown stopped; without a selection none of them resumes. */
  readonly idle?: readonly string[];
}

/**
 * The flywheel resumes the way `pan flywheel resume` does: no resume contract,
 * then `/pan-flywheel` re-sent, so the loop re-orients from its skill.
 */
async function resumeFlywheelConversation(): Promise<{ status: number; body: unknown }> {
  const [{ resumeFlywheel }, { FlywheelAlreadyRunning }] = await Promise.all([
    import('../../../lib/flywheel/actions.js'),
    import('../../../lib/flywheel/errors.js'),
  ]);
  try {
    await resumeFlywheel();
    return { status: 200, body: { reattached: false } };
  } catch (error) {
    if (error instanceof FlywheelAlreadyRunning) return { status: 200, body: { reattached: true } };
    return { status: 500, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

/** MemAvailable against the governor's reserves, without stepping its hysteresis (D-11). */
async function readPressureNow(): Promise<BackendRestartPressure | null> {
  try {
    const availableBytes = (await readProcMemory()).memAvailable;
    if (availableBytes === null) return null;
    const { softBytes, hardBytes } = readGovernorReserves();
    const band = availableBytes >= softBytes ? 'ok' : availableBytes >= hardBytes ? 'soft' : 'hard';
    return { band, availableBytes };
  } catch {
    return null;
  }
}

const defaultDeps: BackendRestartRecoveryDeps = {
  listConversations: () => listConversations(),
  getConversation: (name) => getConversationByName(name),
  liveSessions: () => listLiveConversationSessions(),
  isPaused: (tmuxSession) => getAgentState(tmuxSession)?.paused === true,
  isHeld: (name) => readHeldKickoff(name) !== null,
  stoppedSince: conversationStoppedSince,
  settledNames: settledConversationNames,
  closedIssues: async (issueIds) => new Set([...await readIssueStates(issueIds, { heldOnly: true }) ?? []].flatMap(([id, state]) => (state === 'closed' ? [id] : []))),
  pressureBand: async () => automaticResumeBand(await assessMemoryPressure()),
  resume: async (name, resumeCause, sendResumeMessage) => (name === FLYWHEEL_CONVERSATION_SESSION
    ? resumeFlywheelConversation()
    : decodeDoorResponse(await handleConversationResume(name, sendResumeMessage ? {} : { sendResumeContract: false }, { resolveSessionFile, resumeCause }))),
  liveAgentIds: () => listLiveAgentIds(),
  hasAgentState: (agentId) => getAgentState(agentId) !== null,
  resumeAgent: async (agentId, message, opts) => (await import('../../../lib/agents/resume.js')).resumeAgent(agentId, message, opts),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
  describeConversation: (name) => describeConversation(name),
  describeAgent: (agentId) => describeAgent(agentId),
  pressureNow: readPressureNow,
  loadOffer,
  saveOffer,
  isShutdownRecordPresent: isShutdownDrainingSync,
  startRunMarker: () => startDashboardRunMarker(),
  selectCandidates: (input) => selectRestartCandidates(input),
};

/** PAN-5836: test-only switch; a peer test server's Resume all does not wait for the governor. */
export const ADMIT_ALL_ENV = 'OVERDECK_RESTART_RECOVERY_ADMIT_ALL';

/** Deps the environment overrides (PAN-5836). A primary dashboard never skips the governor. */
export function restartRecoveryEnvOverrides(env: NodeJS.ProcessEnv = process.env): Partial<BackendRestartRecoveryDeps> {
  if (env[ADMIT_ALL_ENV] !== '1') return {};
  if (!isPeerDashboardProcess(env)) {
    console.warn(`[backend-restart-recovery] ignoring ${ADMIT_ALL_ENV}: not a peer dashboard`);
    return {};
  }
  console.log(`[backend-restart-recovery] ${ADMIT_ALL_ENV}=1: Resume all does not wait for the resource governor (peer test server)`);
  return { pressureBand: async () => 'ok' };
}

interface Capture {
  /** What stopped the sessions: `shutdown` turns the stop-mark rule off. */
  cause: BackendRestartRecoverySnapshot['cause'];
  lostAtMs: number;
  names: string[];
  /** Work agents a shutdown stopped, resumed after the conversations. */
  agents: BackendRestartAgent[];
  /** Open conversations a shutdown stopped between turns; never also in `names`. */
  idle: string[];
  /** Conversation names and agent ids a person answered for, in any browser (PAN-7512). */
  answered: Set<string>;
  /** What the shutdown stopped; null for another cause. */
  stopped: BackendRestartStoppedCounts | null;
  /** The backend is back; false while it is down. */
  restored: boolean;
  /** `names` holds only conversations the restart left stopped. */
  settled: boolean;
  /** The `ended_at` each row had when the offer first saw it ended. */
  endedAtSeen: Map<string, string>;
  /** Names whose resume failed: their next `ended_at` change is the failure's own, not a stop. */
  rebaseline: Set<string>;
  /** Display facts per conversation name or agent id, filled in the background. */
  details: Map<string, BackendRestartItemDetails>;
  /** Sessions the offer leaves out, with the reason, keyed by name or agent id. */
  notListed: Map<string, BackendRestartNotListed>;
  /** No inventory has confirmed yet which agents are live: keep them, but do not offer them (PAN-7052). */
  agentsUnverified?: boolean;
  /** A backend loss's work-agent scan has not ended yet: the capture stays even while empty. */
  agentScanPending?: boolean;
}

interface MutableRun {
  state: 'running' | 'done';
  startedAt: string;
  finishedAt: string | null;
  current: string | null;
  waitingForPressure: boolean;
  cancelled: boolean;
  results: BackendRestartResumeResult[];
  /** The items the run was started with. */
  conversations: BackendRestartConversation[];
  agents: BackendRestartAgent[];
  idle: BackendRestartConversation[];
  /** The cause and counts of the offer the run started from; the snapshot keeps them after the offer empties. */
  cause: BackendRestartRecoverySnapshot['cause'];
  stopped: BackendRestartStoppedCounts | null;
}

let deps: BackendRestartRecoveryDeps = defaultDeps;
let capture: Capture | null = null;
let run: MutableRun | null = null;
/** Bumped by the test reset, so a boot from an earlier test never lands in a later one. */
let bootGeneration = 0;

/** Nothing is left to offer. */
function isEmpty(current: Capture): boolean {
  return current.names.length === 0 && current.agents.length === 0 && current.idle.length === 0;
}

function toPersisted(current: Capture): PersistedOffer {
  const answered = [...current.answered].filter((id) => current.names.includes(id) || current.agents.some((agent) => agent.id === id));
  return {
    version: 1,
    cause: current.cause,
    lostAtMs: current.lostAtMs,
    names: [...current.names],
    agents: [...current.agents],
    idle: [...current.idle],
    ...(answered.length > 0 ? { answered } : {}),
    stopped: current.stopped,
    settled: current.settled,
    ...(current.agentsUnverified ? { agentsUnverified: true } : {}),
    endedAtSeen: Object.fromEntries(current.endedAtSeen),
    details: Object.fromEntries([...current.details].filter(([id]) => current.names.includes(id) || current.idle.includes(id) || current.agents.some((agent) => agent.id === id))),
    notListed: [...current.notListed.values()],
  };
}

/** Save the offer as it stands now, or delete it when there is none. Never throws. */
function persist(): void {
  const offer = capture && !isEmpty(capture) ? toPersisted(capture) : null;
  void deps.saveOffer(offer).catch((error: unknown) => {
    console.warn(`[backend-restart-recovery] could not save the offer: ${error instanceof Error ? error.message : String(error)}`);
  });
}

/** An operator conversation this machine owns and can resume. */
function isResumableHere(row: RecoveryConversationRow): boolean {
  return row.tmuxSession.startsWith('conv-') && !row.archivedAt && row.origin !== 'vault' && !row.releasedTo;
}

/** Why a conversation drops out of the offer for good, or null. Records first-seen `ended_at`. */
function dropReason(row: RecoveryConversationRow | null, live: ReadonlySet<string>, current: Capture): string | null {
  if (!row) return 'not found';
  if (row.archivedAt) return 'archived';
  if (row.origin === 'vault' || row.releasedTo) return 'owned by another machine';
  if (live.has(row.tmuxSession)) return 'already running';
  // The drain's own stops recorded stop marks: after a shutdown they say nothing.
  if (current.cause !== 'shutdown' && deps.stoppedSince(row.name, current.lostAtMs - RESTART_EXIT_WINDOW_MS)) return 'stopped on purpose';
  if (row.status === 'ended' && row.endedAt) {
    const seen = current.endedAtSeen.get(row.name);
    if (seen === undefined) current.endedAtSeen.set(row.name, row.endedAt);
    else if (seen !== row.endedAt) {
      if (!current.rebaseline.delete(row.name)) return 'stopped on purpose';
      current.endedAtSeen.set(row.name, row.endedAt);
    }
  }
  if (deps.isPaused(row.tmuxSession)) return 'paused';
  if (deps.isHeld(row.name)) return 'held';
  return null;
}

/** Record the conversations live at the moment the backend went down. */
export function noteBackendLost(): void {
  const now = deps.now();
  const cutoff = now - RESTART_EXIT_WINDOW_MS;
  // A conversation the last shutdown stopped idle stays idle, however recently it ended (PAN-6884).
  const carriedIdle = capture?.idle ?? [];
  const names = deps.listConversations()
    .filter(isResumableHere)
    .filter((row) => row.status === 'active' || (row.endedAt !== null && Date.parse(row.endedAt) >= cutoff && !carriedIdle.includes(row.name)))
    .map((row) => row.name);
  // A new loss is a new incident: a fresh loss time and fresh baselines, so a
  // conversation resumed after the last restart is never read as stopped on
  // purpose. Names the last offer still holds carry over.
  const carried = capture?.names ?? [];
  const agents = capture?.agents ?? [];
  const cause = capture?.cause ?? 'backend-restart';
  const details = capture?.details ?? new Map<string, BackendRestartItemDetails>();
  const previousLossMs = capture?.lostAtMs ?? 0;
  if (run?.state === 'running') run.cancelled = true;
  run = null;
  const merged = [...new Set([...carried, ...names])];
  const current: Capture = {
    cause,
    lostAtMs: now,
    names: merged,
    agents,
    idle: carriedIdle.filter((name) => !merged.includes(name)),
    answered: answersWithout(capture?.answered, names),
    stopped: capture?.stopped ?? null,
    restored: false,
    settled: false,
    endedAtSeen: new Map(),
    rebaseline: new Set(),
    details,
    notListed: new Map(),
    agentScanPending: true,
  };
  capture = current;
  fillDetails(current, merged, agents.map((agent) => agent.id));
  persist();
  void scanAgentsAtLoss(current, now, previousLossMs).catch((error: unknown) => {
    console.warn(`[backend-restart-recovery] work-agent scan failed: ${error instanceof Error ? error.message : String(error)}`);
    if (capture === current) endAgentScan(current);
  });
}

/** Work agents active in the 10 minutes before the loss join the incident (PAN-5803, D-6). */
async function scanAgentsAtLoss(current: Capture, lostAtMs: number, previousLossMs: number): Promise<void> {
  const found = await deps.selectCandidates({ endedAtMs: lostAtMs, windowEndMs: lostAtMs + LOSS_SCAN_SLACK_MS, kinds: ['agent'] });
  if (capture !== current) return;
  const held = new Set(current.agents.map((agent) => agent.id));
  for (const agent of found.agents) {
    // It worked again since the previous loss, so an earlier answer does not count for it.
    if (wroteSince(agent.lastActivityAt, previousLossMs + LOSS_SCAN_SLACK_MS)) current.answered.delete(agent.id);
    if (held.has(agent.id)) continue;
    current.agents.push({ id: agent.id, issueId: agent.issueId, label: agent.label });
    current.details.set(agent.id, itemDetails(agent));
  }
  for (const entry of found.notListed) current.notListed.set(entry.id, entry);
  endAgentScan(current);
}

function endAgentScan(current: Capture): void {
  current.agentScanPending = false;
  if (isEmpty(current) && run?.state !== 'running') capture = null;
  else if (current.agents.length > 0) console.log(`[backend-restart-recovery] ${current.agents.length} work agent(s) were active before the terminal backend went down`);
  persist();
}

/** Fill the display facts of items that entered `current`, in the background. A missing entry renders without details. */
function fillDetails(current: Capture, names: readonly string[], agentIds: readonly string[]): void {
  const warn = (error: unknown) => {
    console.warn(`[backend-restart-recovery] could not describe an offered session: ${error instanceof Error ? error.message : String(error)}`);
  };
  for (const name of names) {
    if (current.details.has(name)) continue;
    void deps.describeConversation(name).then((found) => {
      current.details.set(name, found);
      if (capture === current) persist();
    }, warn);
  }
  for (const agentId of agentIds) {
    if (current.details.has(agentId)) continue;
    void deps.describeAgent(agentId).then((found) => {
      current.details.set(agentId, found);
      if (capture === current) persist();
    }, warn);
  }
}

/**
 * Offer what a safe shutdown stopped (PAN-5342, D-9/D-10). Takes every stopped
 * session: `sortStoppedSessions` splits them into interrupted work, open idle
 * conversations and settled ones, which are only counted (PAN-6884). The offer
 * is settled at once; names an existing offer still holds carry over, unless
 * this shutdown stopped that conversation again.
 */
export function seedShutdownOffer(sessions: readonly ShutdownStoppedSession[]): void {
  const stopped = sortStoppedSessions(sessions, deps.settledNames);
  const agents = new Map((capture?.agents ?? []).map((agent) => [agent.id, agent]));
  for (const session of stopped.agents) {
    agents.set(session.id, { id: session.id, issueId: session.issueId ?? null, label: session.label });
  }
  const carried = (capture?.names ?? []).filter((name) => !stopped.idle.includes(name));
  const merged = [...new Set([...carried, ...stopped.interrupted])];
  const idle = [...new Set([...(capture?.idle ?? []), ...stopped.idle])].filter((name) => !merged.includes(name));
  if (run?.state === 'running') run.cancelled = true;
  run = null;
  if (merged.length === 0 && agents.size === 0 && idle.length === 0) {
    capture = null;
    persist();
    return;
  }
  const endedAtSeen = new Map<string, string>();
  for (const name of [...merged, ...idle]) {
    const row = deps.getConversation(name);
    if (row?.status === 'ended' && row.endedAt) endedAtSeen.set(name, row.endedAt);
  }
  capture = {
    cause: 'shutdown',
    lostAtMs: deps.now(),
    names: merged,
    agents: [...agents.values()],
    idle,
    answered: answersWithout(capture?.answered, [...stopped.interrupted, ...stopped.agents.map((agent) => agent.id)]),
    stopped: stopped.counts,
    restored: true,
    settled: true,
    endedAtSeen,
    rebaseline: new Set(),
    details: capture?.details ?? new Map(),
    notListed: new Map(),
  };
  fillDetails(capture, [...merged, ...idle], [...agents.keys()]);
  persist();
  console.log(`[backend-restart-recovery] shutdown stopped ${stopped.counts.total} session(s); offering ${merged.length} conversation(s), ${agents.size} agent(s) and ${idle.length} idle conversation(s)`);
}

/** The backend is back: settle which recorded conversations it left stopped. */
export function noteBackendRestored(): void {
  if (!capture) return;
  capture.restored = true;
  void settle().catch((error: unknown) => {
    console.warn(`[backend-restart-recovery] settle failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}

async function settle(): Promise<void> {
  const current = capture;
  if (!current || !current.restored || current.settled) return;
  const live = await deps.liveSessions();
  // The backend did not answer: try again on the next read.
  if (!live || capture !== current || !current.restored) return;
  current.names = current.names.filter((name) => {
    const row = deps.getConversation(name);
    if (row === null || live.has(row.tmuxSession)) return false;
    if (row.status === 'ended' && row.endedAt) current.endedAtSeen.set(name, row.endedAt);
    return true;
  });
  current.settled = true;
  if (isEmpty(current) && !current.agentScanPending) {
    capture = null;
    persist();
    return;
  }
  persist();
  console.log(`[backend-restart-recovery] ${current.names.length} conversation(s) stopped when the terminal backend restarted; offering Resume all`);
}

/** Why an agent drops out of the offer, or null; `unknown` when the inventory did not answer. */
function agentDropReason(agentId: string, live: ReadonlySet<string> | null): 'already running' | 'not found' | 'unknown' | null {
  if (!deps.hasAgentState(agentId)) return 'not found';
  if (live === null) return 'unknown';
  return live.has(agentId) ? 'already running' : null;
}

interface Offer {
  conversations: BackendRestartConversation[];
  agents: BackendRestartAgent[];
  idle: BackendRestartConversation[];
}

const NO_OFFER: Offer = { conversations: [], agents: [], idle: [] };

/** Drop reasons the snapshot lists under "not listed"; live, missing and failed items are not. */
const ISSUE_CLOSED = 'its issue is closed';
const NOT_LISTED_DROPS: ReadonlySet<string> = new Set([ISSUE_CLOSED, 'archived', 'owned by another machine', 'paused', 'held', 'stopped on purpose', 'settled']);

/** What Resume all would resume now, pruning the conversations and agents that dropped out. */
async function offered(): Promise<Offer> {
  await settle();
  const current = capture;
  if (!current?.settled) return NO_OFFER;
  const live = await deps.liveSessions();
  if (!live || capture !== current) return NO_OFFER;
  // Work on a closed issue is finished: nobody has to resume it. An issue nobody knows about stays offered.
  const issueOf = (name: string) => deps.getConversation(name)?.issueId;
  const closed = await deps.closedIssues([...current.agents.map((agent) => agent.issueId), ...[...current.names, ...current.idle].map(issueOf)].flatMap((id) => id ?? []));
  if (capture !== current) return NO_OFFER;
  const isClosed = (issueId: string | null | undefined): boolean => !!issueId && closed.has(issueId.toUpperCase());
  const conversations: BackendRestartConversation[] = [];
  const idle: BackendRestartConversation[] = [];
  const keep = (name: string, into: BackendRestartConversation[], settled: boolean) => {
    const row = deps.getConversation(name);
    if (!row) return false;
    const drop = dropReason(row, live, current) ?? (isClosed(row.issueId) ? ISSUE_CLOSED : settled ? 'settled' : null);
    if (drop !== null) {
      if (NOT_LISTED_DROPS.has(drop)) current.notListed.set(name, { id: name, kind: 'conversation', label: row.title ?? row.name, reason: drop });
      return false;
    }
    into.push({ ...current.details.get(name), name: row.name, title: row.title });
    return true;
  };
  const settledInterrupted = deps.settledNames(current.names, { exceptIdle: true });
  current.names = current.names.filter((name) => keep(name, conversations, settledInterrupted.has(name)));
  const settledIdle = deps.settledNames(current.idle);
  current.idle = current.idle.filter((name) => keep(name, idle, settledIdle.has(name)));
  const liveAgents = current.agents.length > 0 ? await deps.liveAgentIds() : null;
  if (capture !== current) return NO_OFFER;
  // An unreadable inventory keeps every agent: only a live pane, a missing state or a closed issue drops one.
  const kept = current.agents.filter((agent) => {
    const drop = agentDropReason(agent.id, liveAgents);
    if (drop !== null && drop !== 'unknown') return false;
    if (!isClosed(agent.issueId)) return true;
    current.notListed.set(agent.id, { id: agent.id, kind: 'agent', label: agent.label, reason: ISSUE_CLOSED });
    return false;
  });
  current.agents = kept;
  if (liveAgents !== null) current.agentsUnverified = false;
  if (isEmpty(current) && run?.state !== 'running' && !current.agentScanPending) capture = null;
  persist();
  const shownAgents = current.agentsUnverified ? [] : kept;
  return { conversations, idle, agents: shownAgents.map((agent) => ({ ...current.details.get(agent.id), ...agent })) };
}

export async function getBackendRestartRecoverySnapshot(): Promise<BackendRestartRecoverySnapshot> {
  const { conversations, agents, idle } = await offered();
  let pressure: BackendRestartPressure | null;
  try {
    pressure = await deps.pressureNow();
  } catch {
    pressure = null;
  }
  const interrupted = [...conversations.map((conversation) => conversation.name), ...agents.map((agent) => agent.id)];
  return {
    lostAt: (conversations.length > 0 || agents.length > 0 || idle.length > 0) && capture ? new Date(capture.lostAtMs).toISOString() : null,
    cause: capture?.cause ?? run?.cause ?? 'backend-restart',
    conversations,
    agents,
    idle,
    ...(interrupted.length > 0 && interrupted.every((id) => capture?.answered.has(id)) ? { answered: true } : {}),
    stopped: capture ? capture.stopped : run?.stopped ?? null,
    run: run
      ? {
        state: run.state,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        current: run.current,
        waitingForPressure: run.waitingForPressure,
        results: [...run.results],
        conversations: [...run.conversations],
        agents: [...run.agents],
        idle: [...run.idle],
      }
      : null,
    notListed: capture ? [...capture.notListed.values()] : [],
    pressure,
  };
}

async function waitForPressure(active: MutableRun): Promise<void> {
  while (!active.cancelled) {
    let band: MemoryPressureBand | 'unknown';
    try {
      band = await deps.pressureBand();
    } catch (error) {
      // No verdict is not a yes: wait and ask again.
      console.warn(`[backend-restart-recovery] governor check failed, waiting: ${error instanceof Error ? error.message : String(error)}`);
      band = 'unknown';
    }
    if (band === 'ok') break;
    active.waitingForPressure = true;
    await deps.sleep(PRESSURE_WAIT_MS);
  }
  active.waitingForPressure = false;
}

async function resumeOne(name: string, current: Capture, sendResumeMessage: boolean): Promise<BackendRestartResumeResult> {
  const row = deps.getConversation(name);
  const live = await deps.liveSessions();
  if (!live) return { name, outcome: 'failed', reason: 'the terminal backend did not answer' };
  const drop = dropReason(row, live, current);
  if (drop === 'already running') return { name, outcome: 'already-running' };
  if (drop) return { name, outcome: 'skipped', reason: drop };
  let failed = false;
  try {
    const response = await deps.resume(name, current.cause === 'shutdown' ? 'operator' : 'system', sendResumeMessage);
    const body = response.body as { error?: unknown; reattached?: unknown } | null;
    if (response.status >= 400) {
      failed = true;
      return { name, outcome: 'failed', reason: typeof body?.error === 'string' ? body.error : `resume answered ${response.status}` };
    }
    return { name, outcome: body?.reattached === true ? 'already-running' : 'resumed' };
  } catch (error) {
    failed = true;
    return { name, outcome: 'failed', reason: error instanceof Error ? error.message : String(error) };
  } finally {
    // A failed resume may end the row again, now or after the lifecycle poll
    // saw its pane come up and die; that is not a stop on purpose.
    if (failed) {
      const after = deps.getConversation(name);
      if (after?.status === 'ended' && after.endedAt) current.endedAtSeen.set(name, after.endedAt);
      current.rebaseline.add(name);
    }
  }
}

async function resumeOneAgent(agentId: string, current: Capture): Promise<BackendRestartResumeResult> {
  const drop = agentDropReason(agentId, await deps.liveAgentIds());
  if (drop === 'already running') return { name: agentId, outcome: 'already-running' };
  if (drop === 'not found') return { name: agentId, outcome: 'skipped', reason: 'not found' };
  if (drop === 'unknown') return { name: agentId, outcome: 'failed', reason: 'the terminal backend did not answer' };
  try {
    const result = await deps.resumeAgent(agentId, undefined, { resumeCause: current.cause === 'shutdown' ? 'operator' : 'system' });
    return result.success
      ? { name: agentId, outcome: 'resumed' }
      : { name: agentId, outcome: 'failed', reason: result.error ?? 'resume failed' };
  } catch (error) {
    return { name: agentId, outcome: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
}

async function runResumeAll(
  active: MutableRun,
  offer: Offer,
  current: Capture,
): Promise<void> {
  const steps: Array<{ id: string; resume: () => Promise<BackendRestartResumeResult> }> = [
    ...offer.conversations.map(({ name }) => ({ id: name, resume: () => resumeOne(name, current, true) })),
    ...offer.agents.map(({ id }) => ({ id, resume: () => resumeOneAgent(id, current) })),
    ...offer.idle.map(({ name }) => ({ id: name, resume: () => resumeOne(name, current, false) })),
  ];
  try {
    for (const step of steps) {
      await waitForPressure(active);
      if (active.cancelled) break;
      active.current = step.id;
      active.results.push(await step.resume());
      active.current = null;
    }
  } finally {
    active.current = null;
    active.waitingForPressure = false;
    active.state = 'done';
    active.finishedAt = new Date(deps.now()).toISOString();
    const resumed = active.results.filter((result) => result.outcome === 'resumed').length;
    console.log(`[backend-restart-recovery] Resume all ${active.cancelled ? 'cancelled' : 'finished'}: ${resumed} of ${steps.length} resumed`);
  }
}

export type ResumeAllStart =
  | { started: true; conversations: number; agents?: number; idle?: number }
  | { started: false; reason: 'running' | 'nothing-to-resume' };

/**
 * Start Resume all in the background. Refuses while a run is in progress.
 * With a selection, only the offered items it names run; the rest stay offered.
 * Without one, the idle conversations stay offered too (PAN-6884).
 */
export async function startBackendRestartResumeAll(selection?: ResumeSelection): Promise<ResumeAllStart> {
  if (run?.state === 'running') return { started: false, reason: 'running' };
  // Reserve the run before the first await, so a second POST sees it running.
  const previous = run;
  const active: MutableRun = {
    state: 'running',
    startedAt: new Date(deps.now()).toISOString(),
    finishedAt: null,
    current: null,
    waitingForPressure: false,
    cancelled: false,
    results: [],
    conversations: [],
    agents: [],
    idle: [],
    cause: capture?.cause ?? 'backend-restart',
    stopped: null,
  };
  run = active;
  const everything = await offered();
  const offer = selectFromOffer(everything, selection);
  const current = capture;
  if (run !== active || active.cancelled) return { started: false, reason: 'nothing-to-resume' };
  if ((offer.conversations.length === 0 && offer.agents.length === 0 && offer.idle.length === 0) || !current) {
    run = previous;
    return { started: false, reason: 'nothing-to-resume' };
  }
  active.conversations = offer.conversations;
  active.agents = offer.agents;
  active.idle = offer.idle;
  active.cause = current.cause;
  active.stopped = current.stopped;
  // A started run answers for everything offered now, also what was not selected (PAN-7512).
  answerBackendRestartRecovery({
    conversations: everything.conversations.map((conversation) => conversation.name),
    agents: everything.agents.map((agent) => agent.id),
  });
  void runResumeAll(active, offer, current).catch(() => undefined);
  return {
    started: true,
    conversations: offer.conversations.length,
    ...(offer.agents.length > 0 ? { agents: offer.agents.length } : {}),
    ...(offer.idle.length > 0 ? { idle: offer.idle.length } : {}),
  };
}

function selectFromOffer(offer: Offer, selection: ResumeSelection | undefined): Offer {
  if (!selection) return { ...offer, idle: [] };
  const names = new Set(selection.conversations ?? []);
  const agentIds = new Set(selection.agents ?? []);
  const idleNames = new Set(selection.idle ?? []);
  return {
    conversations: offer.conversations.filter((conversation) => names.has(conversation.name)),
    agents: offer.agents.filter((agent) => agentIds.has(agent.id)),
    idle: offer.idle.filter((conversation) => idleNames.has(conversation.name)),
  };
}

/**
 * Remember an answer for the offered sessions the selection names, or for all
 * interrupted ones without a selection (PAN-7512). Idle ones need none: they
 * are never asked about. False without an offer.
 */
export function answerBackendRestartRecovery(selection?: ResumeSelection): boolean {
  if (!capture) return false;
  const held = new Set([...capture.names, ...capture.agents.map((agent) => agent.id)]);
  const named = selection ? [...(selection.conversations ?? []), ...(selection.agents ?? [])] : held;
  for (const id of named) if (held.has(id)) capture.answered.add(id);
  persist();
  return true;
}

/** Stop a running Resume all before its next resume, keeping the offer. False when none runs. */
export function stopBackendRestartResumeAll(): boolean {
  if (run?.state !== 'running') return false;
  run.cancelled = true;
  return true;
}

/** Drop the offer. A running Resume all stops before its next resume; the one in flight finishes. */
export function dismissBackendRestartRecovery(): void {
  if (run?.state === 'running') run.cancelled = true;
  capture = null;
  run = null;
  persist();
}

/**
 * Take a persisted offer into the service. With a capture already present (a
 * loss seen before the load finished) merge names, agents and details into it,
 * keeping its cause.
 */
function adoptPersisted(offer: PersistedOffer): void {
  if (capture) {
    const current = capture;
    // A saved answer counts only for what the capture does not hold yet: that stopped since it was saved.
    const held = new Set([...current.names, ...current.idle, ...current.agents.map((agent) => agent.id)]);
    for (const id of offer.answered ?? []) if (!held.has(id)) current.answered.add(id);
    current.names = [...new Set([...current.names, ...offer.names.filter((name) => !current.idle.includes(name))])];
    current.idle = [...new Set([...current.idle, ...(offer.idle ?? [])])].filter((name) => !current.names.includes(name));
    const agents = new Map(offer.agents.map((agent) => [agent.id, agent]));
    for (const agent of current.agents) agents.set(agent.id, agent);
    current.agents = [...agents.values()];
    for (const [id, found] of Object.entries(offer.details)) if (!current.details.has(id)) current.details.set(id, found);
    persist();
    return;
  }
  capture = {
    cause: offer.cause,
    lostAtMs: offer.lostAtMs,
    names: [...offer.names],
    agents: [...offer.agents],
    idle: [...(offer.idle ?? [])],
    answered: new Set(offer.answered),
    stopped: offer.stopped ?? null,
    restored: true,
    settled: offer.settled,
    agentsUnverified: offer.agentsUnverified ?? !offer.settled,
    endedAtSeen: new Map(Object.entries(offer.endedAtSeen)),
    rebaseline: new Set(),
    details: new Map(Object.entries(offer.details)),
    notListed: new Map(offer.notListed.map((entry) => [entry.id, entry])),
  };
  console.log(`[backend-restart-recovery] loaded a saved ${offer.cause} offer of ${offer.names.length} conversation(s), ${offer.agents.length} agent(s) and ${capture.idle.length} idle conversation(s)`);
}

function itemDetails(item: BackendRestartItemDetails & { role?: string | null }): BackendRestartItemDetails & { role?: string | null } {
  return {
    session: item.session,
    projectKey: item.projectKey ?? null,
    projectName: item.projectName ?? null,
    harness: item.harness ?? null,
    model: item.model ?? null,
    lastActivityAt: item.lastActivityAt ?? null,
    ...(item.role !== undefined ? { role: item.role } : {}),
  };
}

/**
 * Offer the sessions an unclean restart stopped (PAN-5803, WI-7). Only items
 * the current offer does not hold are added: with none, the offer and its loss
 * time (its incident) stay, and only the answers for what was found go
 * (PAN-7512). A shutdown offer keeps its
 * cause and takes the new items in; any other becomes a `reboot` offer that
 * carries the names it still holds.
 */
export function seedRebootOffer(lostAtMs: number, found: RestartCandidates, reason = 'unclean'): void {
  const heldNames = new Set(capture?.names ?? []);
  const heldAgents = new Set((capture?.agents ?? []).map((agent) => agent.id));
  const freshConversations = found.conversations.filter((conversation) => !heldNames.has(conversation.name));
  const freshAgents = found.agents.filter((agent) => !heldAgents.has(agent.id));
  // A candidate ran until the last run ended, so it stopped again, held by the offer or not (PAN-7512).
  const answered = answersWithout(capture?.answered, [...found.conversations.map((conversation) => conversation.name), ...found.agents.map((agent) => agent.id)]);
  const asksAgain = answered.size < (capture?.answered.size ?? 0);
  if (capture) capture.answered = answered;
  if (freshConversations.length === 0 && freshAgents.length === 0) {
    if (asksAgain) persist();
    return;
  }
  if (run?.state === 'running') run.cancelled = true;
  run = null;
  const details = capture?.details ?? new Map<string, BackendRestartItemDetails>();
  for (const conversation of freshConversations) details.set(conversation.name, itemDetails(conversation));
  for (const agent of freshAgents) details.set(agent.id, itemDetails(agent));
  const names = [...heldNames, ...freshConversations.map((conversation) => conversation.name)];
  const agents: BackendRestartAgent[] = [
    ...(capture?.agents ?? []),
    ...freshAgents.map((agent) => ({ id: agent.id, issueId: agent.issueId, label: agent.label })),
  ];
  const idle = (capture?.idle ?? []).filter((name) => !names.includes(name));
  const notListed = capture?.cause === 'shutdown' ? capture.notListed : new Map<string, BackendRestartNotListed>();
  for (const entry of found.notListed) notListed.set(entry.id, entry);
  const endedAtSeen = capture?.cause === 'shutdown' ? capture.endedAtSeen : new Map<string, string>();
  for (const conversation of freshConversations) {
    const row = deps.getConversation(conversation.name);
    if (row?.status === 'ended' && row.endedAt && !endedAtSeen.has(conversation.name)) endedAtSeen.set(conversation.name, row.endedAt);
  }
  if (capture?.cause === 'shutdown') {
    capture.names = names;
    capture.idle = idle;
    capture.agents = agents;
  } else {
    capture = {
      cause: 'reboot',
      lostAtMs,
      names,
      agents,
      idle,
      answered,
      stopped: capture?.stopped ?? null,
      restored: true,
      settled: false,
      endedAtSeen,
      rebaseline: new Set(),
      details,
      notListed,
    };
  }
  console.log(`[backend-restart-recovery] unclean restart (${reason}): offering ${freshConversations.length} conversation(s) and ${freshAgents.length} agent(s)`);
  persist();
}

async function bootRestartRecovery(shutdownPending: boolean): Promise<void> {
  const generation = bootGeneration;
  let persisted: PersistedOffer | null = null;
  try {
    persisted = await deps.loadOffer();
  } catch (error) {
    console.warn(`[backend-restart-recovery] could not load the saved offer: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (generation !== bootGeneration) return;
  if (persisted) adoptPersisted(persisted);
  // A failed load must not leave the run without a marker.
  const verdict = await deps.startRunMarker();
  if (generation !== bootGeneration || !verdict.unclean || shutdownPending) return;
  const found = await deps.selectCandidates({ endedAtMs: verdict.endedAtMs, windowEndMs: verdict.windowEndMs, kinds: ['conversation', 'agent'] });
  if (generation !== bootGeneration) return;
  const [sessions, agents] = await Promise.all([deps.liveSessions(), deps.liveAgentIds()]);
  if (generation !== bootGeneration) return;
  if (!sessions || !agents) {
    // PAN-7052: Herdr may come back in a second or, started by hand, in an hour. The offer is saved
    // now, so a dashboard restart meanwhile keeps it, and stays unsettled: `settle` drops what turns
    // out to be live and shows the rest on the first read the backend answers.
    console.warn(`[backend-restart-recovery] unclean restart (${verdict.reason}): the terminal backend does not answer yet; the offer appears when it does`);
    seedRebootOffer(verdict.endedAtMs, found, verdict.reason);
    if (capture) capture.agentsUnverified = true;
    return;
  }
  seedRebootOffer(verdict.endedAtMs, {
    conversations: found.conversations.filter((conversation) => !sessions.has(conversation.session ?? `conv-${conversation.name}`)),
    agents: found.agents.filter((agent) => !agents.has(agent.id)),
    notListed: found.notListed,
  }, verdict.reason);
}

/** Subscribe to the backend's connection edges, load the saved offer and seed an unclean-restart offer. Primary dashboard only. */
export function startBackendRestartRecovery(overrides: Partial<BackendRestartRecoveryDeps> = {}): void {
  deps = { ...defaultDeps, ...restartRecoveryEnvOverrides(), ...overrides };
  // Read before startShutdownServices consumes the record (D-5): a shutdown seeds its own offer.
  const shutdownPending = deps.isShutdownRecordPresent();
  onBackendConnectionChange({ lost: noteBackendLost, restored: noteBackendRestored });
  void bootRestartRecovery(shutdownPending).catch((error: unknown) => {
    console.warn(`[backend-restart-recovery] boot failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}

/** Test seam: forget all state and restore the default deps. */
export function _resetBackendRestartRecoveryForTests(): void {
  bootGeneration += 1;
  if (run?.state === 'running') run.cancelled = true;
  deps = defaultDeps;
  capture = null;
  run = null;
}
