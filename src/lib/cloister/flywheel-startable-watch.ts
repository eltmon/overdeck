/**
 * watchStartableOrderItems (PAN-6956): the deacon-lite routine that notices
 * when the Flywheel loop leaves an order-book item at "Starts next".
 *
 * Starting a book item depends on the loop doing its skill's Phase 2 every
 * tick. `watchFlywheelLoop` only notices a loop whose ticks stop; a loop that
 * keeps ticking while it ignores startable items looks healthy to it. This
 * routine closes that gap. It reads the dashboard's `GET /api/flywheel/status`
 * (the deacon child has no shared issue service, so only the dashboard knows
 * `orderBook.startable`) once per patrol.
 *
 * While the run is `running`, an item counts as unlaunched when it is in
 * `orderBook.startable`, has no row in the status's in-flight board (no
 * workspace, and not named in the loop's own tick), has no active handoff
 * conversation and no live agent, and, once the loop was told about it, has no
 * open pull request. Then:
 *
 * 1. Once an item has been unlaunched for more than `STARTABLE_GRACE_MS`
 *    (30 min), the routine sends the Flywheel one message through the agent
 *    delivery door (the `pan tell` path) naming every such item.
 * 2. If a tick that started after the message ends and the item is still
 *    unlaunched, the loop missed it twice: the routine raises a needs-you row
 *    in the activity feed (`flywheel-startable:<id>`). A tick already running
 *    when the message landed may print its marker without having read it, so
 *    the tick right after the one current at the message does not count; the
 *    one after that does (`tick >= told + 2`). A lower tick number means a new
 *    loop conversation, whose ticks all started after the message.
 * 3. When the item starts or leaves the list, its state is forgotten, and an
 *    open needs-you row is replaced by a diagnostic row with the same id. The
 *    feed itself also drops the row when the issue's work agent starts.
 *
 * State lives only in this process's memory. A run that is not `running`
 * clears it. PAN-7274: a row outlives the process that raised it, so the first
 * answered check after a start reads the open rows back from the feed and takes
 * them over. The routine never throws.
 */
import { FLYWHEEL_STARTABLE_ID_PREFIX, type ActivityFeedResponse, type FlywheelDerivedStatus } from '@overdeck/contracts';

import { emitActivityEntry, type EmitActivityOptions } from '../activity-logger.js';
import { deliverAgentMessage } from '../agents/delivery.js';
import { getInternalToken, INTERNAL_TOKEN_HEADER } from '../internal-token.js';
import { FLYWHEEL_CONVERSATION_SESSION } from '../flywheel/constants.js';

/** How long an item may stay startable with no launch before the loop is told. */
export const STARTABLE_GRACE_MS = 30 * 60_000;

const ROUTINE = 'watchStartableOrderItems';
const CALLER = `deacon-lite:${ROUTINE}`;

/** What the routine reads from the dashboard's Flywheel status. */
export interface StartableStatusRead {
  run: string;
  /** The newest tick marker's number and time, or null with no tick. */
  lastTick: { tick: number; at: string } | null;
  /** `orderBook.startable`, upper-case; null when the status has no list. */
  startable: readonly string[] | null;
  /** Upper-case ids with a row on the in-flight board (workspace or tick). */
  onBoard: ReadonlySet<string>;
}

export interface StartableWatchDeps {
  /** Null when the dashboard does not answer. */
  readStatus: () => Promise<StartableStatusRead | null>;
  /** Whether the issue has an active handoff conversation. */
  hasActiveHandoff: (issueId: string) => Promise<boolean>;
  /** Whether an agent of the issue (planner, worker, reviewer) is alive. */
  hasLiveAgent: (issueId: string) => Promise<boolean>;
  /** Whether the issue has an open pull request. Read only for an item the loop was told about. */
  hasOpenPullRequest: (issueId: string) => Promise<boolean | null>;
  /** The issues whose needs-you row is open in the feed. Null when the dashboard does not answer. */
  readOpenRows: () => Promise<readonly string[] | null>;
  /** Delivers the message to the Flywheel loop; throws when it is not delivered. */
  tellFlywheel: (message: string) => Promise<void>;
  log: (message: string, level: 'info' | 'warn', row: Pick<EmitActivityOptions, 'id' | 'audience' | 'needsYou' | 'issueId'>) => void;
  now: () => number;
}

function internalDashboardOrigin(): string {
  const port = Number.parseInt(process.env['API_PORT'] ?? process.env['PORT'] ?? '3011', 10);
  return process.env['OVERDECK_INTERNAL_DASHBOARD_URL'] ?? `http://127.0.0.1:${port}`;
}

/**
 * The parts of a `GET /api/flywheel/status` body the routine reads. Null when
 * the body is not a status. A status with no `orderBook.startable` (a book
 * whose facts were unknown) reads as `startable: null`.
 */
export function parseStartableStatus(body: unknown): StartableStatusRead | null {
  if (typeof body !== 'object' || body === null) return null;
  const status = body as Partial<FlywheelDerivedStatus>;
  if (typeof status.run !== 'string') return null;
  const startable = Array.isArray(status.orderBook?.startable)
    ? status.orderBook.startable.filter((id): id is string => typeof id === 'string').map((id) => id.toUpperCase())
    : null;
  const tick = status.lastTick;
  const rows: readonly unknown[] = Array.isArray(status.inFlight) ? status.inFlight : [];
  return {
    run: status.run,
    lastTick: tick && typeof tick.tick === 'number' && typeof tick.at === 'string' ? { tick: tick.tick, at: tick.at } : null,
    startable,
    onBoard: new Set(rows.flatMap((row) => {
      const issueId = (row as { issueId?: unknown } | null)?.issueId;
      return typeof issueId === 'string' ? [issueId.toUpperCase()] : [];
    })),
  };
}

/** A dashboard route's JSON, read with the internal token as `resumeFlywheelThroughRoute` does. Null when it does not answer. */
async function readDashboard(path: string): Promise<unknown> {
  const origin = internalDashboardOrigin();
  const internalToken = getInternalToken();
  try {
    const response = await fetch(new URL(path, origin), {
      headers: { origin, ...(internalToken ? { [INTERNAL_TOKEN_HEADER]: internalToken } : {}) },
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

const defaultReadStatus = async (): Promise<StartableStatusRead | null> =>
  parseStartableStatus(await readDashboard('/api/flywheel/status'));

/** The issue ids of the open rows in a `GET /api/activity/feed` body; null when it is not one. */
export function parseOpenStartableRows(body: unknown): string[] | null {
  const rows = (body as Partial<ActivityFeedResponse> | null)?.rows;
  if (!Array.isArray(rows)) return null;
  return rows.flatMap((row) => {
    // Rows raised before PAN-7274 name no issue, so the feed holds them as entries.
    const id = row.kind === 'issue' ? row.alertId : row.key.replace(/^entry:/, '');
    return id?.startsWith(FLYWHEEL_STARTABLE_ID_PREFIX) ? [id.slice(FLYWHEEL_STARTABLE_ID_PREFIX.length).toUpperCase()] : [];
  });
}

const defaultReadOpenRows = async (): Promise<string[] | null> =>
  parseOpenStartableRows(await readDashboard('/api/activity/feed'));

async function defaultHasLiveAgent(issueId: string): Promise<boolean> {
  const { listLiveAgentPanes } = await import('../terminal-backends/inventory.js');
  const own = new RegExp(`^(agent|planning)-${issueId.toLowerCase()}(-|$)`);
  return (await listLiveAgentPanes())?.some((pane) => own.test(pane.agentId.toLowerCase())) ?? false;
}

async function defaultHasOpenPullRequest(issueId: string): Promise<boolean | null> {
  const { previewPrFacts } = await import('./pr-facts-preview.js');
  const facts = await previewPrFacts(issueId);
  return facts.open || (facts.error && !facts.verdictUnknown ? null : false);
}

async function defaultHasActiveHandoff(issueId: string): Promise<boolean> {
  const { listIssueConversations } = await import('../overdeck/conversations.js');
  return listIssueConversations(issueId).some((conv) => conv.status === 'active');
}

async function defaultTellFlywheel(message: string): Promise<void> {
  const delivery = await deliverAgentMessage(FLYWHEEL_CONVERSATION_SESSION, message, CALLER);
  if (!delivery.ok) throw new Error(delivery.failure ?? delivery.path);
}

const defaultDeps: StartableWatchDeps = {
  readStatus: defaultReadStatus,
  hasActiveHandoff: defaultHasActiveHandoff,
  hasLiveAgent: defaultHasLiveAgent,
  hasOpenPullRequest: defaultHasOpenPullRequest,
  readOpenRows: defaultReadOpenRows,
  tellFlywheel: defaultTellFlywheel,
  log: (message, level, row) => emitActivityEntry({ source: 'cloister', level, message, link: '/flywheel', ...row }),
  now: () => Date.now(),
};

// ============================================================================
// In-memory state
// ============================================================================

interface TrackedItem {
  /** When the routine first saw the item startable with no launch. */
  since: number;
  /** The newest tick number when the loop was told (0 with no tick); undefined until then. */
  toldAtTick?: number;
  /** A needs-you row is open for the item. */
  raised: boolean;
  /** The row was raised by an earlier process. */
  adopted?: true;
  /** Nobody can say now whether the issue has an open PR, so nothing is raised about it. */
  prUnknown?: boolean;
}

const tracked = new Map<string, TrackedItem>();
/** The rows an earlier process left open were taken over. */
let rowsAdopted = false;

export function __resetStartableWatchStateForTests(): void {
  tracked.clear();
  rowsAdopted = false;
}

const activityId = (issueId: string) => `${FLYWHEEL_STARTABLE_ID_PREFIX}${issueId}`;

function forget(issueId: string, item: TrackedItem, deps: StartableWatchDeps, why: string): void {
  tracked.delete(issueId);
  if (!item.raised) return;
  const message = `${issueId} is no longer waiting on the Flywheel: ${why}`;
  deps.log(message, 'info', { id: activityId(issueId), audience: 'diagnostic', issueId });
  // A row raised before PAN-7274 names no issue, and only a row without one clears it.
  if (item.adopted) deps.log(message, 'info', { id: activityId(issueId), audience: 'diagnostic' });
}

/** Take over the rows an earlier process raised, so that this one can clear them. */
async function adoptOpenRows(now: number, deps: StartableWatchDeps): Promise<void> {
  if (rowsAdopted) return;
  const open = await deps.readOpenRows();
  if (open === null) return; // The next check tries again.
  rowsAdopted = true;
  for (const issueId of open) tracked.set(issueId, { since: now, toldAtTick: 0, raised: true, adopted: true });
}

/** Something works on the issue, or has: the item is not waiting for the Flywheel. */
async function hasStarted(issueId: string, status: StartableStatusRead, deps: StartableWatchDeps): Promise<boolean> {
  if (status.onBoard.has(issueId)) return true;
  if (await deps.hasActiveHandoff(issueId).catch(() => true)) return true;
  if (await deps.hasLiveAgent(issueId).catch(() => false)) return true;
  const item = tracked.get(issueId);
  if (item?.toldAtTick === undefined) return false;
  const open = await deps.hasOpenPullRequest(issueId).catch(() => null);
  item.prUnknown = open === null;
  return open === true;
}

function forgetAll(deps: StartableWatchDeps, why: string): void {
  for (const [issueId, item] of [...tracked]) forget(issueId, item, deps, why);
}

/**
 * The newest tick started after the message told at tick `told` landed: two
 * ticks on, since the next one may already have been running, or a lower
 * number, which is a new loop conversation.
 */
function tickStartedAfter(current: StartableStatusRead['lastTick'], told: number): boolean {
  if (current === null) return false;
  return current.tick >= told + 2 || current.tick < told;
}

// ============================================================================
// The routine
// ============================================================================

export async function watchStartableOrderItems(overrides: Partial<StartableWatchDeps> = {}): Promise<string[]> {
  const deps: StartableWatchDeps = { ...defaultDeps, ...overrides };
  try {
    const now = deps.now();
    const status = await deps.readStatus();
    // An unanswered read changes nothing: the clock keeps running from the last answer.
    if (!status) return [];
    await adoptOpenRows(now, deps);
    if (status.run !== 'running') {
      forgetAll(deps, 'the Flywheel loop is not running');
      return [];
    }
    if (status.startable === null) {
      // The list is unknown, but an item that started has started.
      for (const [issueId, item] of [...tracked]) {
        if (await hasStarted(issueId, status, deps)) forget(issueId, item, deps, 'it started');
      }
      return [];
    }

    const unlaunched: string[] = [];
    for (const issueId of status.startable) {
      if (!(await hasStarted(issueId, status, deps))) unlaunched.push(issueId);
    }
    const pending = new Set(unlaunched);
    for (const [issueId, item] of [...tracked]) {
      if (!pending.has(issueId)) forget(issueId, item, deps, 'it started or is no longer startable');
    }
    for (const issueId of unlaunched) {
      if (!tracked.has(issueId)) tracked.set(issueId, { since: now, raised: false });
    }

    const actions: string[] = [];

    // Second miss: the loop was told, ticked again, and still did not start it.
    for (const issueId of unlaunched) {
      const item = tracked.get(issueId)!;
      if (item.raised || item.prUnknown || item.toldAtTick === undefined || !tickStartedAfter(status.lastTick, item.toldAtTick)) continue;
      item.raised = true;
      const minutes = Math.floor((now - item.since) / 60_000);
      deps.log(
        `${issueId}: This issue has been ready to start for ${minutes} min, and the Flywheel has not started it after a reminder. Start an agent, or take the issue out of the order book on the Flywheel page.`,
        'warn',
        { id: activityId(issueId), audience: 'feed', needsYou: true, issueId },
      );
      actions.push(`${ROUTINE}: raised a needs-you row for ${issueId}, still unstarted after a reminder and another tick`);
    }

    // First miss: one message names every item past the grace period.
    const due = unlaunched.filter((issueId) => {
      const item = tracked.get(issueId)!;
      return item.toldAtTick === undefined && now - item.since > STARTABLE_GRACE_MS;
    });
    if (due.length > 0) {
      // Stamp before delivering, so a failing delivery is not retried every check.
      for (const issueId of due) tracked.get(issueId)!.toldAtTick = status.lastTick?.tick ?? 0;
      const minutes = Math.floor((now - Math.min(...due.map((issueId) => tracked.get(issueId)!.since))) / 60_000);
      const message = `[Deacon] Order book ${due.length === 1 ? 'item' : 'items'} ${due.join(', ')} ${due.length === 1 ? 'has' : 'have'} been in orderBook.startable for ${minutes} min with no workspace, agent or handoff. This tick, start each one (pan start <id>, or a supervised pan handoff for TENET-10 machinery), or write in the tick why you are not starting it (park it, or name the handoff it needs).`;
      try {
        await deps.tellFlywheel(message);
        actions.push(`${ROUTINE}: told the Flywheel to start ${due.join(', ')}, startable for ${minutes} min with no launch`);
      } catch (err) {
        actions.push(`${ROUTINE}: could not tell the Flywheel about ${due.join(', ')} — ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return actions;
  } catch (err) {
    console.error('[deacon-lite] watchStartableOrderItems failed:', err);
    return [];
  }
}
