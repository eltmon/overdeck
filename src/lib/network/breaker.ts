/**
 * PAN-7396: one circuit breaker per host, for this process.
 *
 * After `OPEN_AFTER` connection failures in a row the host counts as
 * unreachable. Background work is then refused at once, without touching the
 * network. When the wait is over, exactly one call goes out as the probe: an answer closes the
 * breaker, another failure doubles the wait. An outage therefore costs one
 * small request per wait, not one per caller.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export const OPEN_AFTER = 3;
export const FIRST_WAIT_MS = 15_000;
export const MAX_WAIT_MS = 90_000;
/** A probe that never settles gives its turn back after this long. */
export const PROBE_LIMIT_MS = 60_000;

export type HostReachability = 'online' | 'degraded' | 'offline';

interface HostState {
  failures: number;
  /** When the next probe may go out; null while the breaker is closed. */
  retryAt: number | null;
  probeStartedAt: number | null;
  offlineSince: number | null;
}

const hosts = new Map<string, HostState>();
const listeners = new Set<(host: string, reachability: HostReachability) => void>();
let random: () => number = Math.random;

function stateOf(host: string): HostState {
  let state = hosts.get(host);
  if (!state) {
    state = { failures: 0, retryAt: null, probeStartedAt: null, offlineSince: null };
    hosts.set(host, state);
  }
  return state;
}

export function hostReachability(host: string): HostReachability {
  const state = hosts.get(host);
  if (!state || state.failures === 0) return 'online';
  return state.retryAt === null ? 'degraded' : 'offline';
}

/** When the host stopped answering, and when it is asked again. Null while it answers. */
export function hostOutage(host: string): { since: number; retryAt: number } | null {
  const state = hosts.get(host);
  return state?.retryAt == null || state.offlineSince === null ? null : { since: state.offlineSince, retryAt: state.retryAt };
}

/** Every host this process cannot reach. */
export function hostOutages(): Array<{ host: string; since: number; retryAt: number }> {
  return [...hosts.keys()].flatMap((host) => {
    const outage = hostOutage(host);
    return outage ? [{ host, ...outage }] : [];
  });
}

/**
 * Called when a host's reachability changes. A listener must not throw. It runs in the async context it
 * was added in, not in that of the request that found out. Returns the unsubscribe function.
 */
export function onHostReachabilityChange(listener: (host: string, reachability: HostReachability) => void): () => void {
  const bound = AsyncLocalStorage.bind(listener);
  listeners.add(bound);
  return () => { listeners.delete(bound); };
}

function changing(host: string, change: () => void): void {
  const before = hostReachability(host);
  change();
  const after = hostReachability(host);
  if (after !== before) for (const listener of listeners) listener(host, after);
}

/** Null when the call may go out (it may be the probe); else when to try again. */
export function takeTurn(host: string, now: number = Date.now()): { retryAt: number } | null {
  const state = hosts.get(host);
  if (!state || state.retryAt === null) return null;
  const probing = state.probeStartedAt !== null && now - state.probeStartedAt < PROBE_LIMIT_MS;
  if (now < state.retryAt || probing) return { retryAt: Math.max(state.retryAt, now + 1_000) };
  state.probeStartedAt = now;
  return null;
}

export function noteAnswered(host: string): void {
  changing(host, () => hosts.delete(host));
}

export function noteUnreachable(host: string, now: number = Date.now()): void {
  changing(host, () => {
    const state = stateOf(host);
    // Calls already in flight when the breaker opened all fail together; they say nothing new.
    if (state.retryAt !== null && now < state.retryAt && state.probeStartedAt === null) return;
    state.failures += 1;
    state.probeStartedAt = null;
    if (state.failures < OPEN_AFTER) return;
    const wait = Math.min(FIRST_WAIT_MS * 2 ** (state.failures - OPEN_AFTER), MAX_WAIT_MS);
    state.offlineSince ??= now;
    state.retryAt = now + Math.round(wait * (0.8 + random() * 0.4));
  });
}

/** The call neither reached the host nor failed to (it was aborted): give a probe's turn back. */
export function releaseTurn(host: string): void {
  const state = hosts.get(host);
  if (state) state.probeStartedAt = null;
}

export function resetBreakersForTests(nextRandom: () => number = Math.random): void {
  hosts.clear();
  listeners.clear();
  random = nextRandom;
}
