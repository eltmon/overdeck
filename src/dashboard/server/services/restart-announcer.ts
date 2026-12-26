/**
 * Restart announcer — surfaces dashboard restarts in the Awareness activity feed.
 *
 * Restart writers (the supervisor watchdog, `pan reload`, `pan restart`) run in
 * separate processes and cannot reach the dashboard's in-process event store —
 * and mid-restart the dashboard is the very thing being killed. So the
 * (re)started server announces instead: it reads
 * `~/.overdeck/restart-status.json` on boot and polls it afterward, emitting
 * one activity entry per new restart-status `ts`. Polling also catches the
 * boot race (the watchdog writes the status a few seconds AFTER the new server
 * is already up) and watchdog give-ups that never restarted anything.
 *
 * The last announced `ts` is persisted in app-settings so a later boot doesn't
 * re-announce, and entries older than ANNOUNCE_MAX_AGE_MS are recorded without
 * being announced — a restart from hours ago is history, not news.
 *
 * PAN-5170: off Linux there is no systemd, so the supervisor-unit-failed check
 * is replaced by probing the supervisor's `/health` endpoint and reporting it
 * in the activity feed when a supervisor it has seen answer stays unreachable
 * for 60 s.
 */
import {
  clearStaleActivity,
  emitActivityEntry,
  type EmitActivityOptions,
} from '../../../lib/activity-logger.js';
import { GREEN_TARGET_UNKNOWN_REASON, readRestartEvents, readRestartStatus, writeRestartStatus, type RestartStatus } from '../../../lib/restart-status.js';
import { getSetting, setSetting } from '../../../lib/overdeck/control-settings.js';
import { getConversationByTmuxSession } from '../../../lib/overdeck/conversations.js';
import { isSupervisorUnitFailed, SUPERVISOR_UNIT_NAME } from '../../../lib/systemd.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { createSettledTtlPromiseCache } from '../../../lib/concurrency.js';
import {
  createSupervisorReachabilityTracker,
  type SupervisorReachabilityTracker,
} from './supervisor-reachability.js';
import { getSupervisorUrl } from '../../../lib/supervisor.js';

export const RESTART_ANNOUNCER_LAST_TS_KEY = 'restart_announcer.last_announced_ts';
const POLL_MS = 15_000;
/** PAN-5972: asking systemd starts a process, so not every pass asks. */
const supervisorUnitFailed = createSettledTtlPromiseCache<'unit', boolean>(60_000);
const BOOTSTRAP_POLL_MS = 1_000;
const BOOTSTRAP_FAST_POLL_COUNT = 30;
const ANNOUNCE_MAX_AGE_MS = 60 * 60_000;
const SUPERVISOR_UNIT_FAILED_REASON = 'supervisor-unit-failed';
const SUPERVISOR_PROBE_TIMEOUT_MS = 2_000;
const SUPERVISOR_DOWN_ACTIVITY_ID = 'supervisor-unreachable';
let supervisorUnitFailureEpisodeActive = false;
let supervisorReachability: SupervisorReachabilityTracker = createSupervisorReachabilityTracker();
/**
 * A supervisor-down row is in the feed; the next answered probe clears it. Null after a start, when
 * the dashboard before this one may have left a row (PAN-6848).
 */
let supervisorDownAnnounced: boolean | null = null;
let cachedSupervisorUrl: string | null = null;

/** Minimal conversation shape the announcer needs from the initiator's tmux session. */
export type InitiatorConversationResolver = (tmuxSession: string) => { id: number; title?: string | null } | null;

/** Default resolver: the conversations DB, keyed by the initiator's tmux session name. */
function resolveInitiatorConversation(tmuxSession: string): { id: number; title?: string | null } | null {
  try {
    return getConversationByTmuxSession(tmuxSession);
  } catch {
    return null;
  }
}

/** Dashboard route for the restart's initiator: flywheel orchestrator → the
 *  flywheel page, conversations → their conversation page. Issue agents route
 *  via the entry's issueId instead (same destination as the issue tree).
 *  The initiator string is a TMUX SESSION NAME (`conv-20260610-4123`), not a
 *  conversation id — `/conv/:key` only resolves numeric ids, so the link must
 *  go through the conversations DB (a name-based link landed on an empty
 *  Command Deck). */
export function initiatorLink(
  initiator: string | undefined,
  resolveConversation: InitiatorConversationResolver = resolveInitiatorConversation,
): string | undefined {
  if (!initiator) return undefined;
  if (initiator === 'conv-flywheel-orchestrator') return '/flywheel';
  if (initiator.startsWith('conv-')) {
    const conv = resolveConversation(initiator);
    return conv ? `/conv/${conv.id}` : undefined;
  }
  return undefined;
}

function describeInitiator(
  initiator: string | undefined,
  resolveConversation: InitiatorConversationResolver,
): string {
  if (!initiator) return '';
  if (initiator === 'conv-flywheel-orchestrator') return ' by the flywheel orchestrator';
  if (initiator.startsWith('conv-')) {
    const conv = resolveConversation(initiator);
    if (conv?.title) return ` by conversation ${conv.id} ("${conv.title}")`;
    if (conv) return ` by conversation ${conv.id}`;
    return ` by conversation ${initiator.slice('conv-'.length)}`;
  }
  return ` by ${initiator}`;
}

/**
 * PAN-6732 FR-10: the `dashboard-restart` prefix puts a completed restart in the feed's
 * one-row-per-day restart family. A failed restart keeps its own row, so it gets no prefix.
 */
function restartActivityId(status: RestartStatus): string {
  return `dashboard-restart:${status.ts}`;
}

/** Map a restart-status entry to an activity-feed entry. Pure; exported for tests. */
export function describeRestart(
  status: RestartStatus,
  resolveConversation: InitiatorConversationResolver = resolveInitiatorConversation,
): EmitActivityOptions {
  const seconds = (status.durationMs / 1000).toFixed(1);
  if (status.trigger === 'watchdog') {
    if (status.gaveUp) {
      return {
        source: 'supervisor',
        level: 'error',
        audience: 'feed',
        message: `Supervisor watchdog GAVE UP restarting the dashboard after ${status.attempts} attempt(s) — manual intervention required`,
        details: status.error,
      };
    }
    if (!status.success) {
      return {
        source: 'supervisor',
        level: 'error',
        audience: 'diagnostic',
        message: `Supervisor watchdog dashboard restart failed (attempt ${status.attempts})${status.reason ? ` — ${status.reason}` : ''}`,
        details: status.error,
      };
    }
    return {
      id: restartActivityId(status),
      source: 'supervisor',
      level: 'warn',
      audience: 'feed',
      message: `Supervisor watchdog restarted the dashboard (attempt ${status.attempts}, ${seconds}s)${status.reason ? ` — ${status.reason}` : ''}`,
    };
  }
  const actor = describeInitiator(status.initiator, resolveConversation);
  // PAN-7173: nothing was restarted, so "restart failed" would hide that a deploy is missing.
  const greenTargetUnknown = !status.success && status.reason === GREEN_TARGET_UNKNOWN_REASON;
  return {
    ...(status.success ? { id: restartActivityId(status) } : {}),
    source: 'dashboard',
    level: status.success ? 'info' : 'error',
    audience: 'feed',
    message: status.success
      ? `Dashboard restarted via ${status.trigger}${actor} (${seconds}s)`
      : greenTargetUnknown
        ? `No green build was deployed: pan reload --green${actor} could not tell what to build`
        : `Dashboard restart via ${status.trigger}${actor} failed`,
    details: status.error,
    issueId: status.issueId,
    link: initiatorLink(status.initiator, resolveConversation),
  };
}

export interface RestartAnnouncerDeps {
  readStatus?: () => Promise<RestartStatus | null>;
  /** The restart event log, oldest first; it keeps the entries a later status replaced (PAN-7173). */
  readEvents?: () => Promise<RestartStatus[]>;
  writeStatus?: (status: RestartStatus) => Promise<void>;
  readSupervisorUnitFailed?: () => Promise<boolean>;
  emit?: (options: EmitActivityOptions) => void;
  clearStale?: typeof clearStaleActivity;
  getLastAnnounced?: () => string | null;
  setLastAnnounced?: (ts: string) => void;
  now?: () => number;
  /** Whether this process is a peer dashboard; defaults to the boot-gate env. */
  isPeer?: () => boolean;
  /** PAN-5170: defaults to process.platform. Off Linux the systemd check is skipped. */
  platform?: NodeJS.Platform;
  /** PAN-5170: GET <supervisor>/health; resolves true when it answers 2xx. */
  probeSupervisor?: () => Promise<boolean>;
  /** PAN-5170: supervisor base URL for the down message. */
  supervisorUrl?: () => string;
}

/** PAN-5170: getSupervisorUrl() reads config.toml synchronously; memoize it. */
function defaultSupervisorUrl(): string {
  cachedSupervisorUrl ??= getSupervisorUrl();
  return cachedSupervisorUrl;
}

async function probeSupervisorHealth(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUPERVISOR_PROBE_TIMEOUT_MS);
  timer.unref?.();
  try {
    const res = await fetch(`${url}/health`, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** PAN-5170: the darwin replacement for syncSupervisorUnitFailureStatus. */
async function checkSupervisorReachable(deps: {
  emit: (options: EmitActivityOptions) => void;
  clearStale: typeof clearStaleActivity;
  now: () => number;
  probe: () => Promise<boolean>;
  url: () => string;
}): Promise<void> {
  const answered = await deps.probe().catch(() => false);
  const report = supervisorReachability.observe(answered, deps.now());
  if (answered && supervisorDownAnnounced === null && await deps.clearStale({
    id: SUPERVISOR_DOWN_ACTIVITY_ID,
    source: 'supervisor',
    level: 'info',
    audience: 'diagnostic',
    message: `The supervisor at ${deps.url()} answers.`,
  })) supervisorDownAnnounced = false;
  if (answered && supervisorDownAnnounced) {
    supervisorDownAnnounced = false;
    deps.emit({
      id: SUPERVISOR_DOWN_ACTIVITY_ID,
      source: 'supervisor',
      level: 'info',
      audience: 'timeline',
      message: `The supervisor at ${deps.url()} answers again.`,
    });
  }
  if (!report) return;
  supervisorDownAnnounced = true;
  deps.emit({
    id: SUPERVISOR_DOWN_ACTIVITY_ID,
    source: 'supervisor',
    level: 'error',
    audience: 'feed',
    needsYou: true,
    desktop: false,
    message: `The supervisor at ${deps.url()} has not answered for ${Math.floor(report.unreachableForMs / 1000)} s. `
      + 'Force Restart and the dashboard watchdog do not work until it runs again. Run `pan up` to start it.',
  });
}

function isSupervisorUnitFailureStatus(status: RestartStatus | null): status is RestartStatus {
  return status?.trigger === 'watchdog'
    && status.success === false
    && status.gaveUp === true
    && status.reason === SUPERVISOR_UNIT_FAILED_REASON;
}

function buildSupervisorUnitFailureStatus(ts: string): RestartStatus {
  return {
    ts,
    trigger: 'watchdog',
    success: false,
    durationMs: 0,
    attempts: 3,
    gaveUp: true,
    reason: SUPERVISOR_UNIT_FAILED_REASON,
    error: `${SUPERVISOR_UNIT_NAME} is in failed state; the systemd restart limit was reached and manual intervention is required`,
    pid: process.pid,
  };
}

async function syncSupervisorUnitFailureStatus(
  deps: Required<Pick<RestartAnnouncerDeps, 'readStatus' | 'writeStatus' | 'readSupervisorUnitFailed' | 'now'>>,
): Promise<void> {
  const failed = await deps.readSupervisorUnitFailed().catch(() => false);
  if (!failed) {
    supervisorUnitFailureEpisodeActive = false;
    return;
  }

  const current = await deps.readStatus();
  if (isSupervisorUnitFailureStatus(current)) {
    supervisorUnitFailureEpisodeActive = true;
    return;
  }

  if (supervisorUnitFailureEpisodeActive) return;

  await deps.writeStatus(buildSupervisorUnitFailureStatus(new Date(deps.now()).toISOString()));
  supervisorUnitFailureEpisodeActive = true;
}

/** One announce pass. Exported for tests. Returns true if an entry was emitted. */
export async function announceNewRestart(deps: RestartAnnouncerDeps = {}): Promise<boolean> {
  const readStatus = deps.readStatus
    ?? (() => readRestartStatus().catch(() => null));
  const readEvents = deps.readEvents
    ?? (() => readRestartEvents().catch(() => []));
  const writeStatus = deps.writeStatus
    ?? ((status: RestartStatus) => writeRestartStatus(status));
  const readSupervisorUnitFailed = deps.readSupervisorUnitFailed
    ?? (() => supervisorUnitFailed('unit', isSupervisorUnitFailed));
  const emit = deps.emit ?? emitActivityEntry;
  const getLastAnnounced = deps.getLastAnnounced
    ?? (() => getSetting(RESTART_ANNOUNCER_LAST_TS_KEY));
  const setLastAnnounced = deps.setLastAnnounced
    ?? ((ts: string) => setSetting(RESTART_ANNOUNCER_LAST_TS_KEY, ts));
  const now = deps.now ?? Date.now;
  const platform = deps.platform ?? process.platform;

  if (platform === 'linux') {
    await syncSupervisorUnitFailureStatus({ readStatus, writeStatus, readSupervisorUnitFailed, now });
  } else {
    const url = deps.supervisorUrl ?? defaultSupervisorUrl;
    const probe = deps.probeSupervisor ?? (() => probeSupervisorHealth(url()));
    await checkSupervisorReachable({ emit, clearStale: deps.clearStale ?? clearStaleActivity, now, probe, url });
  }

  const status = await readStatus();
  if (!status || status.phase === 'stopping') return false;
  if (getLastAnnounced() === status.ts) return false;

  const ageMs = now() - Date.parse(status.ts);
  if (!Number.isFinite(ageMs) || ageMs > ANNOUNCE_MAX_AGE_MS) {
    // Too old to announce, but mark as seen so we never retry this one.
    setLastAnnounced(status.ts);
    return false;
  }

  // Emit first — only mark as announced if the emit wasn't silently dropped
  // (e.g. event store not ready yet on boot). Next bootstrap poll will retry.
  // PAN-7173: a restart that followed at once replaced the status of a --green
  // that deployed nothing. Other replaced entries stay unannounced, as before.
  const lastAnnounced = getLastAnnounced() ?? '';
  for (const event of await readEvents()) {
    if (event.reason === GREEN_TARGET_UNKNOWN_REASON && event.ts > lastAnnounced && event.ts < status.ts
      && now() - Date.parse(event.ts) <= ANNOUNCE_MAX_AGE_MS) emit(describeRestart(event));
  }
  emit(describeRestart(status));
  setLastAnnounced(status.ts);
  return true;
}

let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
let runToken = 0;

/**
 * Start the announcer. Returns false, and starts nothing, in a peer dashboard
 * (PAN-3931): a pass writes `restart-status.json` and the shared
 * last-announced setting, so a peer would record the primary's restarts as
 * announced and the primary would never announce them.
 */
export function startRestartAnnouncer(deps: RestartAnnouncerDeps = {}): boolean {
  if ((deps.isPeer ?? isPeerDashboardProcess)()) return false;
  if (running) return true;
  running = true;
  const token = ++runToken;
  let remainingBootstrapPolls = BOOTSTRAP_FAST_POLL_COUNT;

  const schedule = (delayMs: number) => {
    if (!running || token !== runToken) return;
    timer = setTimeout(pass, delayMs);
    timer.unref?.();
  };

  const nextDelay = (emitted: boolean): number => {
    if (emitted) return POLL_MS;
    if (remainingBootstrapPolls > 0) {
      remainingBootstrapPolls -= 1;
      return BOOTSTRAP_POLL_MS;
    }
    return POLL_MS;
  };

  const pass = () => {
    void announceNewRestart(deps)
      .then((emitted) => schedule(nextDelay(emitted)))
      .catch(() => schedule(nextDelay(false)));
  };

  pass();
  return true;
}

export function stopRestartAnnouncer(): void {
  running = false;
  runToken += 1;
  if (timer) clearTimeout(timer);
  timer = null;
  supervisorReachability = createSupervisorReachabilityTracker();
  supervisorDownAnnounced = null;
}
