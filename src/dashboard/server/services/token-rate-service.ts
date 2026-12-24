/**
 * The top bar's token rate, kept current while someone watches (PAN-7208).
 *
 * The first subscriber seeds the ring from the last hour of the cost ledger and
 * starts one timer; each minute after that reads only the new rows and sends
 * every subscriber a complete snapshot. The last subscriber to leave stops the
 * timer, so an unwatched dashboard reads nothing.
 */
import { TOKEN_RATE_RING_MINUTES, type TokenRateSnapshot } from '@overdeck/contracts';

import type { TokenRateRead, TokenRateReadResult } from '../../../lib/overdeck/token-rate-rows.js';
import { runDashboardDbJob } from './dashboard-db-task.js';
import { TokenRateRing } from './token-rate-ring.js';

const MINUTE_MS = 60_000;
/** Lets the last rows of a minute reach the ledger before it is read. */
const SETTLE_MS = 5_000;
/** After a gap this long the tail could be large, so seed again. */
const MAX_TAIL_GAP_MS = 5 * MINUTE_MS;
/** Wall and monotonic clocks this far apart mean a clock change or a sleep. */
const MAX_CLOCK_DRIFT_MS = 30_000;

export interface TokenRateServiceDeps {
  read: (read: TokenRateRead) => Promise<TokenRateReadResult>;
  /** The wall clock, `Date.now`. */
  now: () => number;
  /** A clock that never jumps, `performance.now`. */
  monotonic: () => number;
}

type Listener = (snapshot: TokenRateSnapshot) => void;

export interface TokenRateService {
  subscribe(listener: Listener): () => void;
}

export function createTokenRateService(deps: TokenRateServiceDeps): TokenRateService {
  const ring = new TokenRateRing();
  /** One entry per subscription, so the same function may subscribe twice. */
  const subscriptions = new Set<{ listener: Listener }>();
  let lastGood: { wall: number; monotonic: number; lastId: number } | null = null;
  let latest: TokenRateSnapshot | null = null;
  let inFlight: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failing = false;

  function deliver(listener: Listener, snapshot: TokenRateSnapshot): void {
    try {
      listener(snapshot);
    } catch (error) {
      console.warn('[token-rate] a listener failed:', error);
    }
  }

  function tailId(wall: number, monotonic: number): number | null {
    if (!lastGood) return null;
    const elapsed = monotonic - lastGood.monotonic;
    if (elapsed > MAX_TAIL_GAP_MS) return null;
    if (Math.abs(wall - lastGood.wall - elapsed) > MAX_CLOCK_DRIFT_MS) return null;
    return lastGood.lastId;
  }

  async function runRefresh(): Promise<void> {
    // Read before the await: a clock change during it then shows on the next refresh.
    const wall = deps.now();
    const monotonic = deps.monotonic();
    const seed: TokenRateRead = {
      kind: 'seed',
      sinceMs: (Math.floor(wall / MINUTE_MS) - TOKEN_RATE_RING_MINUTES) * MINUTE_MS,
    };
    try {
      const afterId = tailId(wall, monotonic);
      let seeded = afterId === null;
      let result = await deps.read(afterId === null ? seed : { kind: 'tail', afterId });
      if (!seeded && result.reseed) {
        seeded = true;
        result = await deps.read(seed);
      }
      const now = deps.now();
      if (seeded) ring.clear();
      ring.add(result.rows, now);
      lastGood = { wall, monotonic, lastId: result.lastId };
      latest = ring.snapshot(now);
      failing = false;
    } catch (error) {
      // Nothing is sent: the browser shows the rate as missing once its snapshot is old.
      if (!failing) console.warn('[token-rate] reading the cost ledger failed:', error);
      failing = true;
      return;
    }
    for (const { listener } of [...subscriptions]) deliver(listener, latest);
  }

  function refresh(): void {
    inFlight ??= runRefresh().finally(() => { inFlight = null; });
  }

  function armTimer(): void {
    timer = setTimeout(() => {
      armTimer();
      refresh();
    }, MINUTE_MS - (deps.now() % MINUTE_MS) + SETTLE_MS);
    timer.unref();
  }

  return {
    subscribe(listener) {
      const subscription = { listener };
      subscriptions.add(subscription);
      if (!timer) armTimer();

      const newestFullMinute = (Math.floor(deps.now() / MINUTE_MS) - 1) * MINUTE_MS;
      if (latest && Date.parse(latest.lastMinute) === newestFullMinute) deliver(listener, latest);
      else refresh();

      return () => {
        subscriptions.delete(subscription);
        if (subscriptions.size > 0 || !timer) return;
        clearTimeout(timer);
        timer = null;
      };
    },
  };
}

const service = createTokenRateService({
  read: (read) => runDashboardDbJob<TokenRateReadResult>('readTokenRateRows', read),
  now: () => Date.now(),
  monotonic: () => performance.now(),
});

/** Subscribe to the dashboard's one token rate; returns the unsubscribe function. */
export function subscribeTokenRate(listener: Listener): () => void {
  return service.subscribe(listener);
}
