/**
 * PAN-7396: the one door every request to a forge or tracker goes through.
 *
 * It decides whether the call may go out at all (the host's breaker, low-data
 * mode), then holds it until one of a few slots is free. Wrap exactly one HTTP
 * request or one child process. Never call it inside another `networkCall` for
 * the same host: the inner call would wait for the slot the outer one holds.
 *
 * - `foreground`: the operator waits for it, or it guards an action (merge,
 *   review, close-out). It is tried even while the host is unreachable, because a stale "offline"
 *   must not block a person; and it goes ahead of background work.
 * - `pulse`: the few reads that keep the dashboard's state current. Sent in
 *   low-data mode, held back while the host is unreachable.
 * - `background`: everything else. Refused in low-data mode and while the host is unreachable.
 */
import { noteAnswered, noteUnreachable, releaseTurn, takeTurn } from './breaker.js';
import { isLowData } from './data-mode.js';
import { isConnectionFailure } from './failure.js';

export type NetworkLane = 'foreground' | 'pulse' | 'background';

export const SLOTS_PER_HOST = 4;
/** Slots that work nobody waits for may hold, so a foreground call always finds one soon. */
export const UNATTENDED_SLOTS = 2;
export const LOW_DATA_SLOTS = 2;
export const LOW_DATA_UNATTENDED_SLOTS = 1;

/** The call was not sent. Never a statement about the thing that was asked for. */
export class NetworkPausedError extends Error {
  /** ISO time before which asking again is pointless. */
  readonly until: string;

  constructor(readonly host: string, readonly reason: 'offline' | 'low-data', untilMs: number) {
    super(reason === 'offline' ? `${host} is not reachable; not asked again yet` : `${host} not asked: low-data mode is on`);
    this.name = 'NetworkPausedError';
    this.until = new Date(untilMs).toISOString();
  }
}

interface Waiting {
  lane: NetworkLane;
  start: () => void;
}

interface HostSlots {
  running: number;
  unattended: number;
  waiting: Waiting[];
}

const LOW_DATA_RETRY_MS = 60_000;
const LANE_ORDER: readonly NetworkLane[] = ['foreground', 'pulse', 'background'];
const slotsByHost = new Map<string, HostSlots>();

function startNext(slots: HostSlots): void {
  const low = isLowData();
  for (;;) {
    if (slots.running >= (low ? LOW_DATA_SLOTS : SLOTS_PER_HOST)) return;
    const unattendedFull = slots.unattended >= (low ? LOW_DATA_UNATTENDED_SLOTS : UNATTENDED_SLOTS);
    const lane = LANE_ORDER.find((candidate) => (candidate === 'foreground' || !unattendedFull) && slots.waiting.some((entry) => entry.lane === candidate));
    if (lane === undefined) return;
    const [next] = slots.waiting.splice(slots.waiting.findIndex((entry) => entry.lane === lane), 1);
    slots.running += 1;
    if (lane !== 'foreground') slots.unattended += 1;
    next!.start();
  }
}

async function acquire(host: string, lane: NetworkLane): Promise<() => void> {
  let slots = slotsByHost.get(host);
  if (!slots) {
    slots = { running: 0, unattended: 0, waiting: [] };
    slotsByHost.set(host, slots);
  }
  const held = slots;
  await new Promise<void>((start) => {
    held.waiting.push({ lane, start });
    startNext(held);
  });
  return () => {
    held.running -= 1;
    if (lane !== 'foreground') held.unattended -= 1;
    startNext(held);
  };
}

function refuseWhenPaused(host: string, lane: NetworkLane): void {
  if (lane === 'background' && isLowData()) throw new NetworkPausedError(host, 'low-data', Date.now() + LOW_DATA_RETRY_MS);
}

export async function networkCall<T>(options: { host: string; lane: NetworkLane }, run: () => Promise<T>): Promise<T> {
  const { host, lane } = options;
  refuseWhenPaused(host, lane);
  const release = await acquire(host, lane);
  try {
    // Asked after the wait for a slot: a queue built up before the outage must not go out call by call.
    refuseWhenPaused(host, lane);
    const wait = takeTurn(host);
    if (wait && lane !== 'foreground') throw new NetworkPausedError(host, 'offline', wait.retryAt);
    try {
      const result = await run();
      noteAnswered(host);
      return result;
    } catch (error) {
      if (isConnectionFailure(error)) noteUnreachable(host);
      else if ((error as { name?: unknown } | null)?.name === 'AbortError') releaseTurn(host);
      else noteAnswered(host);
      throw error;
    }
  } finally {
    release();
  }
}

/** Requests running and waiting, for diagnostics. */
export function networkLoad(host: string): { running: number; waiting: number } {
  const slots = slotsByHost.get(host);
  return { running: slots?.running ?? 0, waiting: slots?.waiting.length ?? 0 };
}

export function resetNetworkCallsForTests(): void {
  slotsByHost.clear();
}
