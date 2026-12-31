/**
 * Deferred planning hand-off (PAN-4155).
 *
 * When planning finalizes with auto-start, `completePlanningAutoSpawn` POSTs
 * `/api/agents` once. The spawn can be refused for two reasons: a guardrail
 * (the agent ceiling, leaked specialists, critical RAM, or a stale health
 * snapshot) or an unhealthy workspace Docker stack. The operator's auto-start
 * consent is still `granted` then, because the refusal comes before the
 * consent is claimed. Before this module nothing retried, and the issue sat
 * planned with no work agent until someone ran `pan start`.
 *
 * Now the refusal is journaled as `handoff.deferred`, and deacon-lite's
 * `retryDeferredHandoffs` re-sends the spawn on a backoff. PAN-4710: each retry
 * sends the same scoped acknowledgement as the first request (tight RAM and a
 * high agent count below the ceiling), so a hand-off deferred at the ceiling
 * goes through once the count drops back into the warning band. The ceiling,
 * leaked specialists, CPU saturation and every critical warning still refuse
 * it. When those clear the spawn goes through and spends the consent as
 * usual. After `DEFERRED_HANDOFF_WINDOW_MS` it gives up, records
 * `planning.failed stage=auto-handoff`, and pins a final failure in the
 * activity feed (PAN-6732). A later start clears it: `handoff.started` and
 * `agent.created` both move the issue on.
 *
 * PAN-8174: when the workspace's containers refuse a retry for the second time
 * or later, that row is written at once, in plain words, and the retries go on.
 * A start or a stand-down takes it out of Needs you. `announced` and
 * `announcedReason` in the journal keep the row true (PAN-8269): another
 * container fault replaces it, the same fault sends nothing, `start-in-flight`
 * and `unreachable` keep it, and every other refusal takes it out. A write that
 * was not delivered is sent again at the next retry.
 *
 * The schedule lives in the pipeline journal, never in memory, so a dashboard
 * or deacon restart resumes it where it stood.
 *
 * PAN-5498: complete-planning also journals `handoff.requested` just before
 * it sends the spawn. When the request finishes, a newer entry replaces it.
 * When the dashboard dies mid-request (a slow stack rebuild, then a restart),
 * `handoff.requested` stays the last entry, and the same retry resumes the
 * hand-off after `HANDOFF_REQUEST_RESUME_DELAY_MS`.
 *
 * PAN-5529: a queued container start (`handoff.started`, `queued: true`) whose
 * agent never started is resumed the same way, and the consent read waits on
 * an unreadable record or a claim a live start holds instead of standing down.
 */
import { existsSync } from 'node:fs';

import type { DomainEvent } from '@overdeck/contracts';

import { emitActivityEntry, emitFinalFailure, emitFinalRecovery } from '../activity-logger.js';
import { getAgentState } from '../agents/agent-state-read.js';
import { planningHandoffStartedBy } from '../agents/provenance.js';
import { AUTOMATIC_SPAWN_GUARDRAIL_ACKNOWLEDGEMENT } from '../agents/spawn-guardrail-kinds.js';
import { type AutoSpawnConsentRetryState, readAutoSpawnConsentForRetry } from '../planning/auto-spawn-consent.js';
import { isBridgePoolExhaustedError } from '../docker-bridge-pool.js';
import { liveAgentInventory } from '../terminal-backends/inventory.js';
import { listOurWorkspaces } from '../workspaces/ours.js';
import { getCloisterEventStore } from './event-store-provider.js';
import { appendPipelineEntry, lastPipelineEntry, type PipelineJournalEntry } from './pipeline-journal.js';
import { spawnWorkAgentThroughAgentsEndpoint, type SpawnWorkAgentResult } from './work-agent-start.js';
import { heldAtStart } from '../network/start-hold.js';

/** How long after the first refusal the retries keep going. */
export const DEFERRED_HANDOFF_WINDOW_MS = 2 * 60 * 60_000;
/** Issue → `deferredAt` of a hand-off a low-data start held: it gets one attempt after the release, whatever its window says. */
const heldHandoffs = new Map<string, string>();
const DEFERRED_HANDOFF_BASE_DELAY_MS = 2 * 60_000;
const DEFERRED_HANDOFF_MAX_DELAY_MS = 20 * 60_000;

/**
 * How long a `handoff.requested` entry waits before a retry treats the request
 * as lost. The original request can run a workspace stack rebuild for minutes
 * before it claims the agent start, so an earlier retry could run a second
 * rebuild beside it.
 */
export const HANDOFF_REQUEST_RESUME_DELAY_MS = 10 * 60_000;

/** The delay before retry number `attempt + 1`: 2, 4, 8, 16, then every 20 minutes. */
export function deferredHandoffDelayMs(attempt: number): number {
  return Math.min(DEFERRED_HANDOFF_BASE_DELAY_MS * 2 ** Math.max(0, attempt), DEFERRED_HANDOFF_MAX_DELAY_MS);
}

/**
 * Why the auto-spawn is pending: a spawn guardrail refused it, an unhealthy
 * workspace Docker stack refused it, the request never answered (PAN-5498),
 * or the start gate refused it over a live pane with no running record
 * (PAN-6320).
 */
export type DeferredHandoffReason = 'guardrails' | 'stack-unhealthy' | 'interrupted' | 'start-blocked';

/** The schedule each `handoff.deferred` / `handoff.retried` entry carries. */
interface DeferredHandoffSchedule {
  deferredAt: string;
  attempt: number;
  nextRetryAt: string;
  reason: DeferredHandoffReason;
  lastError?: string;
  /** Why the last retry was refused; it can differ from the `reason` of the deferral. */
  lastSkipReason?: string;
  /** PAN-8174: the Needs you row of this hand-off is shown. */
  announced?: true;
  /** What that row names; an entry from before PAN-8269 carries none. */
  announcedReason?: ContainerRefusalReason;
}

/** What the workspace's containers refused the start with. */
type ContainerRefusalReason = 'docker-network' | 'containers';

/** The number of the retry whose container refusal writes the Needs you row. */
const ANNOUNCE_AT_ATTEMPT = 2;

/** Skip reasons that say nothing about why the containers refused, so a shown row stays. */
const ROW_KEEPING_SKIP_REASONS = new Set(['start-in-flight', 'unreachable']);

function containerRefusalReason(error: string): ContainerRefusalReason {
  return isBridgePoolExhaustedError(error) ? 'docker-network' : 'containers';
}

/** PAN-8174: the Needs you text of a start that the workspace's containers refuse. */
function containerRefusalText(issueId: string, error: string, next: string): string {
  const why = containerRefusalReason(error) === 'docker-network'
    ? 'Docker has no free network for this workspace, so the work has not started.'
    : 'Its containers did not come up, so the work has not started.';
  return `${issueId}: ${why} ${next}`;
}

/**
 * Journal a guardrail- or stack-health-refused planning hand-off. Written by
 * complete-planning at the moment of the refusal; deacon-lite picks it up
 * from there.
 */
export function recordHandoffDeferred(options: {
  workspacePath: string;
  issueId: string;
  error: string;
  httpStatus?: number;
  now?: number;
  reason?: DeferredHandoffReason;
  /** True when the Deacon was frozen at the moment of the deferral (PAN-4210): the retry is journaled but held until it thaws. */
  deaconPaused?: boolean;
}): PipelineJournalEntry {
  const now = options.now ?? Date.now();
  const schedule = {
    deferredAt: new Date(now).toISOString(),
    attempt: 0,
    nextRetryAt: new Date(now + deferredHandoffDelayMs(0)).toISOString(),
  };
  return appendPipelineEntry(options.workspacePath, {
    type: 'handoff.deferred',
    issueId: options.issueId.toUpperCase(),
    source: 'complete-planning',
    data: {
      ...schedule,
      reason: options.reason ?? 'guardrails',
      error: options.error,
      ...(options.httpStatus !== undefined ? { httpStatus: options.httpStatus } : {}),
      ...(options.deaconPaused === true ? { deaconPaused: true } : {}),
    },
  });
}

/**
 * PAN-5498: journal the planning hand-off immediately before complete-planning
 * sends the spawn, so a request that dies with the dashboard is still retried.
 */
export function recordHandoffRequested(options: {
  workspacePath: string;
  issueId: string;
  now?: number;
}): PipelineJournalEntry {
  const now = options.now ?? Date.now();
  const requestedAt = new Date(now).toISOString();
  return appendPipelineEntry(options.workspacePath, {
    type: 'handoff.requested',
    issueId: options.issueId.toUpperCase(),
    source: 'complete-planning',
    data: {
      deferredAt: requestedAt,
      requestedAt,
      attempt: 0,
      nextRetryAt: new Date(now + HANDOFF_REQUEST_RESUME_DELAY_MS).toISOString(),
      reason: 'interrupted',
    },
  });
}

/** The deferral reason a journal entry carries, defaulting to `'guardrails'`. */
function readReason(entry: PipelineJournalEntry): DeferredHandoffReason {
  const reason = entry.data?.['reason'];
  return reason === 'stack-unhealthy' || reason === 'interrupted' || reason === 'start-blocked' ? reason : 'guardrails';
}

/** Plain words for what held up the hand-off, used in activity messages. */
function describeCleared(reason: DeferredHandoffReason): string {
  if (reason === 'stack-unhealthy') return 'after the workspace docker stack recovered';
  if (reason === 'interrupted') return 'after the first start request was interrupted';
  if (reason === 'start-blocked') return 'after the live pane that blocked it cleared';
  return 'after the spawn guardrails cleared';
}

/**
 * PAN-5529: an accepted start that answered `startingContainers` is journaled
 * `handoff.started` with `queued: true`, and its container wait runs only in the
 * dashboard process. A restart before the agent launches loses it, so the
 * entry stays pending: once `HANDOFF_REQUEST_RESUME_DELAY_MS` passes with no
 * work agent started since the request, it is retried like an interrupted one.
 */
function queuedStartSchedule(entry: PipelineJournalEntry): DeferredHandoffSchedule | null {
  if (entry.type !== 'handoff.started' || entry.data?.['queued'] !== true) return null;
  const requestedAt = typeof entry.data['requestedAt'] === 'string' ? entry.data['requestedAt'] : entry.at;
  const requestedAtMs = Date.parse(requestedAt);
  if (Number.isNaN(requestedAtMs)) return null;
  // A retry that was queued again keeps the first deferral, so the window never restarts.
  const deferredAt = typeof entry.data['deferredAt'] === 'string' && !Number.isNaN(Date.parse(entry.data['deferredAt']))
    ? entry.data['deferredAt']
    : requestedAt;
  return {
    deferredAt,
    attempt: typeof entry.data['attempt'] === 'number' ? entry.data['attempt'] : 0,
    nextRetryAt: new Date(Math.max(requestedAtMs, Date.parse(entry.at) || requestedAtMs) + HANDOFF_REQUEST_RESUME_DELAY_MS).toISOString(),
    reason: 'interrupted',
  };
}

/** True when the queued start's work agent is live or started since the request. */
function queuedStartLanded(
  issueId: string,
  schedule: DeferredHandoffSchedule,
  liveAgentIds: ReadonlySet<string>,
  readAgentState: typeof getAgentState,
): boolean {
  const workAgentId = `agent-${issueId.toLowerCase()}`;
  if (liveAgentIds.has(workAgentId)) return true;
  const startedAt = Date.parse(readAgentState(workAgentId)?.startedAt ?? '');
  return !Number.isNaN(startedAt) && startedAt >= Date.parse(schedule.deferredAt);
}

function readSchedule(entry: PipelineJournalEntry): DeferredHandoffSchedule | null {
  const data = entry.data ?? {};
  const deferredAt = typeof data['deferredAt'] === 'string' ? data['deferredAt'] : entry.at;
  const attempt = typeof data['attempt'] === 'number' ? data['attempt'] : 0;
  const nextRetryAt = typeof data['nextRetryAt'] === 'string' ? data['nextRetryAt'] : null;
  if (Number.isNaN(Date.parse(deferredAt)) || !nextRetryAt || Number.isNaN(Date.parse(nextRetryAt))) return null;
  const lastError = typeof data['error'] === 'string' ? data['error'] : undefined;
  const announcedReason = data['announcedReason'];
  return {
    deferredAt, attempt, nextRetryAt, reason: readReason(entry),
    ...(lastError !== undefined ? { lastError } : {}),
    ...(typeof data['skipReason'] === 'string' ? { lastSkipReason: data['skipReason'] } : {}),
    ...(data['announced'] === true ? { announced: true as const } : {}),
    ...(announcedReason === 'docker-network' || announcedReason === 'containers' ? { announcedReason } : {}),
  };
}

/** True while `entry` is still the newest hand-off entry: nothing was journaled after the scan read it. */
function isNewestHandoffEntry(workspacePath: string, entry: PipelineJournalEntry): boolean {
  const latest = lastPipelineEntry(workspacePath, 'handoff.');
  return latest?.at === entry.at && latest?.type === entry.type;
}

/** Why the operator's own action makes the retry moot, or null when it may go ahead. */
function operatorStandDownReason(
  issueId: string,
  deferredAtMs: number,
  liveAgentIds: ReadonlySet<string>,
  readAgentState: typeof getAgentState,
  reason: DeferredHandoffReason,
): string | null {
  const issueLower = issueId.toLowerCase();
  const workAgentId = `agent-${issueLower}`;
  const work = readAgentState(workAgentId);
  // PAN-6320: a start-blocked deferral exists BECAUSE a pane for agent-<issue>
  // is live with no running record, so a listed pane alone is the condition
  // being waited out, not a running agent. It stands down only when the
  // record also says starting or running (or on the checks below); otherwise
  // the retries go on and end in a visible give-up.
  const recordSaysLive = work?.status === 'starting' || work?.status === 'running';
  if (liveAgentIds.has(workAgentId) && (reason !== 'start-blocked' || recordSaysLive)) {
    return 'a work agent is already running';
  }
  const after = (value: string | undefined): boolean => {
    const at = value ? Date.parse(value) : Number.NaN;
    return !Number.isNaN(at) && at > deferredAtMs;
  };
  if (work) {
    if (work.paused === true) return 'the issue is paused';
    if (after(work.startedAt)) return 'the work agent was started after the deferral';
    if (after(work.stoppedAt)) return 'the work agent was stopped after the deferral';
  }
  // The status label is a spawn-time snapshot: since PAN-3917 complete-planning's
  // stop projection writes no state.json, so it never reads anything but
  // 'running' — only startedAt tells us whether this is a new cycle.
  const planning = readAgentState(`planning-${issueLower}`);
  if (planning && after(planning.startedAt)) {
    return 'planning was restarted after the deferral';
  }
  return null;
}

export interface RetryDeferredHandoffsDeps {
  listWorkspaces?: typeof listOurWorkspaces;
  liveAgentInventory?: typeof liveAgentInventory;
  getAgentState?: typeof getAgentState;
  /** `true`/`false` read as `granted`/`gone`; a throw means the consent is unreadable (PAN-5529). */
  readConsent?: (issueId: string) => Promise<boolean | AutoSpawnConsentRetryState>;
  spawn?: (issueId: string, startedBy: string) => Promise<SpawnWorkAgentResult>;
  emitActivity?: typeof emitActivityEntry;
  emitFinalFailure?: typeof emitFinalFailure;
  emitFinalRecovery?: typeof emitFinalRecovery;
}

const inFlight = new Set<string>();

function defaultSpawn(issueId: string, startedBy: string): Promise<SpawnWorkAgentResult> {
  // PAN-4710: the same scoped acknowledgement complete-planning's first request
  // sends. Without it, a hand-off deferred at the ceiling (10/10) was refused
  // again at "agent count high" (8/10), which the first request would have
  // accepted, until the retries gave up.
  return spawnWorkAgentThroughAgentsEndpoint(issueId, undefined, true, startedBy, AUTOMATIC_SPAWN_GUARDRAIL_ACKNOWLEDGEMENT);
}

/** Skip reasons that end the retries without calling it a failure: the operator or the tracker decided. */
const STAND_DOWN_SKIP_REASONS = new Set(['paused', 'troubled', 'closed-issue', 'already-running', 'budget-paused']);
/** Skip reasons no amount of waiting fixes. */
const GIVE_UP_SKIP_REASONS = new Set(['unauthorized']);

/**
 * One deacon-lite pass: for every workspace whose last `handoff.*` entry is a
 * pending deferral, re-send the refused spawn once its backoff has elapsed.
 */
export async function retryDeferredHandoffs(
  now = Date.now(),
  deps: RetryDeferredHandoffsDeps = {},
): Promise<string[]> {
  const actions: string[] = [];
  // An unreadable inventory is indeterminate: a work agent may be alive.
  const inventory = await (deps.liveAgentInventory ?? liveAgentInventory)();
  if (inventory === null) return actions;
  const liveAgentIds = new Set(inventory.panes.map((pane) => pane.agentId));

  let workspaces: ReturnType<typeof listOurWorkspaces>;
  try {
    workspaces = (deps.listWorkspaces ?? listOurWorkspaces)();
  } catch (err) {
    console.error('[deacon-lite] Could not list workspaces for deferred hand-off retries:', err);
    return actions;
  }

  const emitActivity = deps.emitActivity ?? emitActivityEntry;
  const readAgentState = deps.getAgentState ?? getAgentState;

  for (const workspace of workspaces) {
    const issueId = workspace.issueId?.toUpperCase();
    if (!issueId || !workspace.path || !existsSync(workspace.path)) continue;
    const last = lastPipelineEntry(workspace.path, 'handoff.');
    if (!last) continue;
    const queued = queuedStartSchedule(last);
    if (!queued && last.type !== 'handoff.deferred' && last.type !== 'handoff.retried'
      && last.type !== 'handoff.requested') continue;
    const schedule = queued ?? readSchedule(last);
    if (!schedule) continue;
    // A queued start that landed needs nothing; one not yet due waits without a consent read.
    // A first queued start older than the window is left to the read model's "not started"
    // (journals from before PAN-5529); a re-queued retry goes on to the give-up.
    if (queued && (queuedStartLanded(issueId, queued, liveAgentIds, readAgentState) || now < Date.parse(queued.nextRetryAt)
      || (queued.attempt === 0 && !heldHandoffs.has(issueId) && now - Date.parse(queued.deferredAt) >= DEFERRED_HANDOFF_WINDOW_MS))) continue;
    if (inFlight.has(issueId)) continue;
    inFlight.add(issueId);
    try {
      const outcome = await retryOne({
        issueId, workspacePath: workspace.path, schedule, lastEntry: last, now, liveAgentIds, readAgentState, emitActivity, deps,
      });
      if (outcome) actions.push(`retryDeferredHandoffs: ${issueId} ${outcome}`);
    } catch (err) {
      console.error(`[deacon-lite] Deferred hand-off retry failed for ${issueId}:`, err);
    } finally {
      inFlight.delete(issueId);
    }
  }
  return actions;
}

async function retryOne(input: {
  issueId: string;
  workspacePath: string;
  schedule: DeferredHandoffSchedule;
  /** The handoff entry the scan read; a newer one written during the consent await wins. */
  lastEntry: PipelineJournalEntry;
  now: number;
  liveAgentIds: ReadonlySet<string>;
  readAgentState: typeof getAgentState;
  emitActivity: typeof emitActivityEntry;
  deps: RetryDeferredHandoffsDeps;
}): Promise<string | null> {
  const { issueId, workspacePath, schedule, now, emitActivity, deps } = input;
  const deferredAtMs = Date.parse(schedule.deferredAt);

  // PAN-5529: only a missing, spent or revoked consent stands the retry down.
  // An unreadable one, or a claim a live start still holds, waits instead.
  const operatorStandDown = operatorStandDownReason(issueId, deferredAtMs, input.liveAgentIds, input.readAgentState, schedule.reason);
  const consent = operatorStandDown ? null : await readRetryConsent(issueId, deps.readConsent);
  const standDown = operatorStandDown ?? (consent?.kind === 'gone' ? 'auto-start consent is no longer granted' : null);
  const consentHold = consent?.kind === 'hold' ? consent.reason : null;
  // PAN-5498: complete-planning may journal its own outcome while consent is read.
  // Leave a newer entry to the next scan rather than act on this stale one.
  if (!isNewestHandoffEntry(workspacePath, input.lastEntry)) return null;
  if (standDown) {
    return await standDownHandoff(workspacePath, input.lastEntry, issueId, schedule, standDown, standDown, deps);
  }

  // PAN-7396: the time a low-data start holds the hand-off does not count against its window.
  if (heldAtStart({ kind: 'handoff', id: issueId, label: `Start the work agent of ${issueId}`, issueId }, deferredAtMs)) {
    heldHandoffs.set(issueId, schedule.deferredAt);
    return null;
  }
  const releasedNow = heldHandoffs.get(issueId) === schedule.deferredAt && consentHold === null;
  if (releasedNow) heldHandoffs.delete(issueId);

  if (!releasedNow && now - deferredAtMs >= DEFERRED_HANDOFF_WINDOW_MS) {
    const message = consentHold ?? schedule.lastError ?? (schedule.reason === 'stack-unhealthy'
      ? 'the workspace docker stack is still unhealthy'
      : schedule.reason === 'interrupted'
        ? 'the work agent start request never completed'
        : schedule.reason === 'start-blocked'
          ? 'a live pane for the work agent still blocked the start'
          : 'spawn guardrails still refused the work agent');
    // What refused the last retry, which can differ from what deferred the hand-off.
    const refusedBy = consentHold !== null ? 'consent' : schedule.lastSkipReason ?? schedule.reason;
    await giveUpHandoff(workspacePath, issueId, schedule, refusedBy, message, deps);
    return `gave up after ${schedule.attempt} retries`;
  }
  if (consentHold) {
    console.warn(`[deacon-lite] ${issueId} deferred hand-off waits: ${consentHold}`);
    return null;
  }
  if (!releasedNow && now < Date.parse(schedule.nextRetryAt)) return null;

  const attempt = schedule.attempt + 1;
  const startedBy = planningHandoffStartedBy(
    input.readAgentState(`planning-${issueId.toLowerCase()}`)?.startedBy,
  );
  // PAN-4399 review fix: stamped before the spawn call, not after it
  // resolves — `pan start` writes the work agent's own `startedAt` before
  // the endpoint answers, so comparing a real start against this entry's own
  // `at` always reads "started after the hand-off" as false.
  const requestedAt = new Date().toISOString();
  let result: SpawnWorkAgentResult;
  try {
    result = await (deps.spawn ?? defaultSpawn)(issueId, startedBy);
  } catch (err) {
    result = { spawned: false, skippedReason: 'unreachable', error: err instanceof Error ? err.message : String(err) };
  }

  if (result.spawned) {
    appendPipelineEntry(workspacePath, {
      type: 'handoff.started',
      issueId,
      source: 'deacon-lite',
      data: { deferredAt: schedule.deferredAt, attempt, agentId: result.agentId, requestedAt, ...(result.queued ? { queued: true } : {}) },
    });
    const message = `${issueId} work agent started on deferred retry ${attempt} ${describeCleared(schedule.reason)}`;
    if (schedule.announced) {
      await (deps.emitFinalRecovery ?? emitFinalRecovery)({ operation: 'agent-start', issueId, message });
    } else {
      emitActivity({ source: 'plan', level: 'info', audience: 'timeline', message, issueId });
    }
    return `started the work agent on retry ${attempt}`;
  }

  const skipReason = result.skippedReason ?? 'spawn-failed';
  const error = result.error ?? `Work agent startup failed: ${skipReason}`;
  if (STAND_DOWN_SKIP_REASONS.has(skipReason)) {
    return await standDownHandoff(workspacePath, input.lastEntry, issueId, schedule, `the spawn was refused as ${skipReason}: ${error}`, skipReason, deps);
  }
  if (GIVE_UP_SKIP_REASONS.has(skipReason)) {
    await giveUpHandoff(workspacePath, issueId, { ...schedule, attempt }, skipReason, error, deps);
    return `gave up: ${skipReason}`;
  }

  // What Needs you shows after this retry. A write that was not delivered changes
  // nothing here, so the next retry sends it again.
  let announced = schedule.announced === true;
  let announcedReason = schedule.announcedReason;
  if (skipReason === 'stack-unhealthy') {
    const refusal = containerRefusalReason(error);
    if (announced ? refusal !== announcedReason : attempt >= ANNOUNCE_AT_ATTEMPT) {
      // The same id, so another fault replaces the row that is shown.
      const delivered = await (deps.emitFinalFailure ?? emitFinalFailure)({
        operation: 'agent-start',
        message: containerRefusalText(issueId, error, 'Overdeck keeps trying.'),
        issueId,
        details: error,
      });
      if (delivered) {
        announced = true;
        announcedReason = refusal;
      }
    }
  } else if (announced && !ROW_KEEPING_SKIP_REASONS.has(skipReason)) {
    const cleared = await (deps.emitFinalRecovery ?? emitFinalRecovery)({
      operation: 'agent-start',
      issueId,
      message: `${issueId}: the work-agent start now waits for something other than its containers: ${error}`,
    });
    if (cleared) {
      announced = false;
      announcedReason = undefined;
    }
  }

  // A hand-off requested while the spawn or the row was awaited replaces this one.
  if (!isNewestHandoffEntry(workspacePath, input.lastEntry)) {
    return `retry ${attempt} refused (${skipReason}), left a newer hand-off request alone`;
  }
  appendPipelineEntry(workspacePath, {
    type: 'handoff.retried',
    issueId,
    source: 'deacon-lite',
    data: {
      deferredAt: schedule.deferredAt,
      attempt,
      nextRetryAt: new Date(now + deferredHandoffDelayMs(attempt)).toISOString(),
      reason: schedule.reason,
      skipReason,
      error,
      ...(announced ? { announced: true, ...(announcedReason ? { announcedReason } : {}) } : {}),
    },
  });
  return `retry ${attempt} refused (${skipReason})`;
}

/** The consent read for one retry: go ahead, stand down, or wait with a reason. */
async function readRetryConsent(
  issueId: string,
  readConsent: RetryDeferredHandoffsDeps['readConsent'],
): Promise<{ kind: 'granted' | 'gone' } | { kind: 'hold'; reason: string }> {
  try {
    const consent = await (readConsent ?? readAutoSpawnConsentForRetry)(issueId);
    if (consent === true || consent === 'granted') return { kind: 'granted' };
    if (consent === 'in-flight') return { kind: 'hold', reason: 'another start still holds the auto-start consent claim' };
    return { kind: 'gone' };
  } catch (err) {
    return { kind: 'hold', reason: `the auto-start consent could not be read: ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function standDownHandoff(
  workspacePath: string,
  /** The handoff entry the scan read. */
  lastEntry: PipelineJournalEntry,
  issueId: string,
  schedule: DeferredHandoffSchedule,
  reason: string,
  label: string,
  deps: RetryDeferredHandoffsDeps,
): Promise<string> {
  const message = `${issueId} deferred work-agent start no longer retried: ${reason}`;
  if (schedule.announced) {
    // Nothing else takes the row out of Needs you: a pause, for one, clears no row. So the hand-off
    // stays open until the row is out, and the next pass tries again.
    const cleared = await (deps.emitFinalRecovery ?? emitFinalRecovery)({ operation: 'agent-start', issueId, message });
    if (!cleared) return `stand-down waits: its Needs you row could not be taken out (${label})`;
  } else {
    (deps.emitActivity ?? emitActivityEntry)({ source: 'plan', level: 'info', audience: 'timeline', message, issueId });
  }
  // A hand-off requested while the row was taken out must not be ended with this one.
  if (!isNewestHandoffEntry(workspacePath, lastEntry)) return 'left a newer hand-off request alone';
  appendPipelineEntry(workspacePath, {
    type: 'handoff.abandoned',
    issueId,
    source: 'deacon-lite',
    data: { deferredAt: schedule.deferredAt, attempt: schedule.attempt, outcome: 'stood-down', reason },
  });
  return `stood down: ${label}`;
}

async function giveUpHandoff(
  workspacePath: string,
  issueId: string,
  schedule: DeferredHandoffSchedule,
  skipReason: string,
  error: string,
  deps: RetryDeferredHandoffsDeps,
): Promise<void> {
  appendPipelineEntry(workspacePath, {
    type: 'handoff.abandoned',
    issueId,
    source: 'deacon-lite',
    data: { deferredAt: schedule.deferredAt, attempt: schedule.attempt, outcome: 'gave-up', skipReason, error },
  });
  const details = { workAgentSkipReason: skipReason, workAgentError: error, attempts: schedule.attempt };
  console.warn(`[deacon-lite] ${issueId} deferred auto-handoff gave up after ${schedule.attempt} retries (${skipReason}): ${error}`);
  try {
    getCloisterEventStore()?.append({
      type: 'planning.failed',
      timestamp: new Date().toISOString(),
      payload: { issueId, error, stage: 'auto-handoff', ...details },
    } as unknown as Omit<DomainEvent, 'sequence'>);
  } catch (err) {
    console.warn(`[deacon-lite] Could not record planning.failed for ${issueId}:`, err);
  }
  await (deps.emitFinalFailure ?? emitFinalFailure)({
    operation: 'agent-start',
    message: skipReason === 'stack-unhealthy'
      ? containerRefusalText(issueId, error, 'Overdeck stopped trying. Start it again when there is room.')
      : `${issueId} planning complete, but the work agent never started: ${error}. Run pan start ${issueId} once resources allow.`,
    issueId,
    details: JSON.stringify(details),
  });
}
