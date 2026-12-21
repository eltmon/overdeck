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
 * workspace, and not named in the loop's own tick), and has no active handoff
 * conversation. Then:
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
 *    open needs-you row is replaced by a diagnostic row with the same id.
 *
 * State lives only in this process's memory. A run that is not `running`
 * clears it. The routine never throws.
 */
import type { FlywheelDerivedStatus } from '@overdeck/contracts';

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
  /** Delivers the message to the Flywheel loop; throws when it is not delivered. */
  tellFlywheel: (message: string) => Promise<void>;
  log: (message: string, level: 'info' | 'warn', row: Pick<EmitActivityOptions, 'id' | 'audience' | 'needsYou'>) => void;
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

/** The dashboard route with the internal token, as `resumeFlywheelThroughRoute` calls it. Null when it does not answer. */
async function defaultReadStatus(): Promise<StartableStatusRead | null> {
  const origin = internalDashboardOrigin();
  const internalToken = getInternalToken();
  try {
    const response = await fetch(new URL('/api/flywheel/status', origin), {
      headers: { origin, ...(internalToken ? { [INTERNAL_TOKEN_HEADER]: internalToken } : {}) },
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) return null;
    return parseStartableStatus(await response.json());
  } catch {
    return null;
  }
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
}

const tracked = new Map<string, TrackedItem>();

export function __resetStartableWatchStateForTests(): void {
  tracked.clear();
}

const activityId = (issueId: string) => `flywheel-startable:${issueId}`;

function forget(issueId: string, item: TrackedItem, deps: StartableWatchDeps, why: string): void {
  tracked.delete(issueId);
  if (item.raised) deps.log(`${issueId} is no longer waiting on the Flywheel: ${why}`, 'info', { id: activityId(issueId), audience: 'diagnostic' });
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
    if (status.run !== 'running') {
      forgetAll(deps, 'the Flywheel loop is not running');
      return [];
    }
    if (status.startable === null) return [];

    const unlaunched: string[] = [];
    for (const issueId of status.startable) {
      if (status.onBoard.has(issueId)) continue;
      if (await deps.hasActiveHandoff(issueId).catch(() => true)) continue;
      unlaunched.push(issueId);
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
      if (item.raised || item.toldAtTick === undefined || !tickStartedAfter(status.lastTick, item.toldAtTick)) continue;
      item.raised = true;
      const minutes = Math.floor((now - item.since) / 60_000);
      deps.log(
        `${issueId} has been ready to start for ${minutes} min and the Flywheel has not started it, even after a reminder and another tick. Start it (pan start ${issueId}, or a supervised handoff), or park it.`,
        'warn',
        { id: activityId(issueId), audience: 'feed', needsYou: true },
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
