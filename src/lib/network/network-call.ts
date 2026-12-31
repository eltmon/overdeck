/**
 * PAN-7396: the one door every request to a forge or tracker goes through.
 *
 * It decides whether the call may go out at all (the host's breaker, low-data
 * mode), then holds it until one of a few slots is free. Wrap exactly one HTTP
 * request or one child process. A call inside another one for the same host
 * runs in the outer call's slot, so nesting cannot deadlock.
 *
 * - `foreground`: the operator waits for it, or it guards an action (merge,
 *   review, close-out). It is tried even while the host is unreachable, because a stale "offline"
 *   must not block a person; and it goes ahead of background work.
 * - `pulse`: the few reads that keep the dashboard's state current. Sent in
 *   low-data mode, held back while the host is unreachable.
 * - `background`: everything else. Refused in low-data mode and while the host is unreachable. After a start it waits
 *   until it is known what changed (`first-answer.ts`, PAN-7441).
 *
 * The lane comes from the call, else from the nearest `withNetworkLane`, else
 * it is the process default: `background`, or `foreground` in the CLI. A caller
 * that forgets to name a lane is therefore the one that waits, not the one that floods.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { noteAnswered, noteUnreachable, releaseTurn, takeTurn } from './breaker.js';
import { isLowData, pendingDataMode } from './data-mode.js';
import { isConnectionFailure, isServerAnswer } from './failure.js';
import { firstAnswer, resetFirstAnswerForTests, type FirstAnswer } from './first-answer.js';

export type NetworkLane = 'foreground' | 'pulse' | 'background';

export const SLOTS_PER_HOST = 4;
/** Slots that work nobody waits for may hold, so a foreground call always finds one soon. */
export const UNATTENDED_SLOTS = 2;
export const LOW_DATA_SLOTS = 2;
export const LOW_DATA_UNATTENDED_SLOTS = 1;
/** PAN-7439: one turn for each of the two connections of `github-quota/connection.ts`. */
export const CONNECTION_SLOTS = 2;
export const CONNECTION_UNATTENDED_SLOTS = 1;

/**
 * PAN-7439: what a call takes a turn for, once a process keeps its connections to a host. `connection` is a request over
 * them, `program` a child process with a connection of its own. They are counted apart, so a long program holds up no request.
 * PAN-8205: `patient` is a request that an external agent may answer minutes later, so it holds up no short one.
 */
export type SlotKind = 'connection' | 'program' | 'patient';

/** How long a call waits for a slot before it is given up. */
export const MAX_WAIT_FOR_SLOT_MS: Record<NetworkLane, number> = { foreground: 30_000, pulse: 60_000, background: 60_000 };

/** PAN-7438: how long what a person or an agent started counts as deliberate. A poller that a click starts keeps its context for ever. */
export const DELIBERATE_FOR_MS = 10 * 60_000;

interface LaneContext {
  /** Left out: the default of the process or of the caller. */
  lane?: NetworkLane;
  /** When the person or agent asked for it, in epoch milliseconds. */
  deliberateSince?: number;
  /** Somebody waits for an answer that this helps to give. */
  waitedFor?: boolean;
}

const laneContext = new AsyncLocalStorage<LaneContext>();
/** The slots held around the running code. A timer keeps this context after the slot is gone, so each says whether it still counts. */
const heldHosts = new AsyncLocalStorage<ReadonlyMap<string, { live: boolean }>>();
let defaultLane: NetworkLane = 'background';

/** Run `fn` with `lane` for every network call it makes that names none itself. What was deliberate around it stays so. */
export function withNetworkLane<T>(lane: NetworkLane, fn: () => T): T {
  return laneContext.run({ ...laneContext.getStore(), lane }, fn);
}

/**
 * The `foreground` lane for what a person or an agent asked for (PAN-7438): the GitHub budget never refuses it.
 * `since` is when they asked; give it when one request enters here more than once.
 */
export function withDeliberateLane<T>(fn: () => T, since: number = Date.now()): T {
  return laneContext.run({ lane: 'foreground', deliberateSince: since }, fn);
}

/** Somebody asked for this and waits, but no sooner than others: as `withDeliberateLane`, in the lane it has (PAN-7552). */
export function asAsked<T>(fn: () => T, since: number = Date.now()): T {
  return laneContext.run({ ...laneContext.getStore(), deliberateSince: since }, fn);
}

/**
 * Overdeck sends this by itself, but somebody waits for an answer that needs it: the GitHub budget counts it as the look
 * that it is, and does not refuse it when no place is left (PAN-7570). Around something shared, it takes the mark of the
 * one who asked first away.
 */
export function asWaitedFor<T>(fn: () => T): T {
  const { lane } = laneContext.getStore() ?? {};
  return laneContext.run({ ...(lane ? { lane } : {}), waitedFor: true }, fn);
}

/**
 * Overdeck's own work that a request only sets off, such as a page that names a project (PAN-7681): in the default lane,
 * and nobody asked for it, although the request around it is a person's.
 */
export function asOwnWork<T>(fn: () => T): T {
  return laneContext.run({}, fn);
}

export function isWaitedFor(): boolean {
  return laneContext.getStore()?.waitedFor === true;
}

export function currentNetworkLane(): NetworkLane | undefined {
  return laneContext.getStore()?.lane;
}

/** Whether a person or an agent asked for what runs now. */
export function isDeliberate(now: number = Date.now()): boolean {
  const since = laneContext.getStore()?.deliberateSince;
  return since !== undefined && now - since < DELIBERATE_FOR_MS;
}

/** The CLI sets `foreground` once: a person waits for every command. */
export function setDefaultNetworkLane(lane: NetworkLane): void {
  defaultLane = lane;
}

export function defaultNetworkLane(): NetworkLane {
  return defaultLane;
}

/** Part of the message when the budget refused a look. Readers that turn an error into a value keep it as text. */
export const BUDGET_USED_UP = 'the budget for looks is used up';

/** The call was not sent. Never a statement about the thing that was asked for. */
export class NetworkPausedError extends Error {
  /** ISO time before which asking again is pointless. */
  readonly until: string;

  constructor(readonly host: string, readonly reason: 'offline' | 'low-data' | 'busy' | 'budget' | 'not-yet', untilMs: number) {
    super(reason === 'offline' ? `${host} is not reachable; not asked again yet`
      : reason === 'low-data' ? `${host} not asked: low-data mode is on`
        : reason === 'budget' ? `${host} not asked: ${BUDGET_USED_UP}`
          : reason === 'not-yet' ? `${host} not asked: what changed is not known yet`
            : `${host} not asked: too many requests are waiting`);
    this.name = 'NetworkPausedError';
    this.until = new Date(untilMs).toISOString();
  }
}

interface Waiting {
  lane: NetworkLane;
  /** `first`: it got the turn of the first connection. */
  start: (first: boolean) => void;
}

interface HostSlots {
  kind: SlotKind | undefined;
  running: number;
  unattended: number;
  /** Whether the turn of the first connection is taken. Unattended work never gets the second one. */
  firstTaken: boolean;
  waiting: Waiting[];
}

/** A request that ends at its caller's time limit says "no answer" about the host only after this long in flight. */
export const SILENT_AFTER_MS = 5_000;
const LOW_DATA_RETRY_MS = 60_000;
const BUSY_RETRY_MS = 30_000;
const LANE_ORDER: readonly NetworkLane[] = ['foreground', 'pulse', 'background'];
const slotsByHost = new Map<string, HostSlots>();

const slotsKey = (host: string, kind: SlotKind | undefined): string => (kind ? `${host} ${kind}` : host);

function limitsOf(kind: SlotKind | undefined): { all: number; unattended: number } {
  if (kind === 'connection') return { all: CONNECTION_SLOTS, unattended: CONNECTION_UNATTENDED_SLOTS };
  return isLowData() ? { all: LOW_DATA_SLOTS, unattended: LOW_DATA_UNATTENDED_SLOTS } : { all: SLOTS_PER_HOST, unattended: UNATTENDED_SLOTS };
}

function startNext(slots: HostSlots): void {
  const limits = limitsOf(slots.kind);
  for (;;) {
    if (slots.running >= limits.all) return;
    const unattendedFull = slots.unattended >= limits.unattended || (slots.kind === 'connection' && slots.firstTaken);
    const lane = LANE_ORDER.find((candidate) => (candidate === 'foreground' || !unattendedFull) && slots.waiting.some((entry) => entry.lane === candidate));
    if (lane === undefined) return;
    const [next] = slots.waiting.splice(slots.waiting.findIndex((entry) => entry.lane === lane), 1);
    slots.running += 1;
    if (lane !== 'foreground') slots.unattended += 1;
    const first = !slots.firstTaken;
    slots.firstTaken = true;
    next!.start(first);
  }
}

async function acquire({ host, signal, slots: kind, maxWaitMs }: NetworkCallOptions, lane: NetworkLane): Promise<() => void> {
  signal?.throwIfAborted();
  let slots = slotsByHost.get(slotsKey(host, kind));
  if (!slots) {
    slots = { kind, running: 0, unattended: 0, firstTaken: false, waiting: [] };
    slotsByHost.set(slotsKey(host, kind), slots);
  }
  const held = slots;
  const limit = maxWaitMs ?? MAX_WAIT_FOR_SLOT_MS[lane];
  const first = await new Promise<boolean>((resolve, reject) => {
    // A caller that gave up must leave the queue: otherwise its request still goes out, for nobody.
    const leave = (error: unknown) => {
      const index = held.waiting.indexOf(entry);
      if (index === -1) return;
      held.waiting.splice(index, 1);
      done();
      reject(error);
    };
    const onAbort = () => leave(signal!.reason);
    const timer = limit === Infinity ? undefined
      : setTimeout(() => leave(new NetworkPausedError(host, 'busy', Date.now() + BUSY_RETRY_MS)), limit);
    timer?.unref?.();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const entry: Waiting = { lane, start: (isFirst) => { done(); resolve(isFirst); } };
    signal?.addEventListener('abort', onAbort, { once: true });
    held.waiting.push(entry);
    startNext(held);
  });
  return () => {
    held.running -= 1;
    if (lane !== 'foreground') held.unattended -= 1;
    if (first) held.firstTaken = false;
    startNext(held);
  };
}

function refuseWhenPaused(host: string, lane: NetworkLane): void {
  if (lane === 'background' && isLowData()) throw new NetworkPausedError(host, 'low-data', Date.now() + LOW_DATA_RETRY_MS);
}

/** Resolves when the first answer after a start came, and throws `NetworkPausedError` when the wait for it brought none. */
export async function untilFirstAnswer(host: string, wait: Promise<FirstAnswer>, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const answer = await new Promise<FirstAnswer>((resolve, reject) => {
    const onAbort = () => reject(signal!.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    void wait.then((came) => {
      signal?.removeEventListener('abort', onAbort);
      resolve(came);
    });
  });
  if (!answer.came) throw new NetworkPausedError(host, 'not-yet', answer.retryAt);
}

export interface NetworkCallOptions {
  host: string;
  lane?: NetworkLane;
  /** Give the caller's own time limit here, so a call it no longer waits for is not sent. */
  signal?: AbortSignal;
  /** Without it, every call to the host takes a turn of the same kind. */
  slots?: SlotKind;
  /** The longest wait for a turn, instead of `MAX_WAIT_FOR_SLOT_MS`. `Infinity`: until it comes. */
  maxWaitMs?: number;
}

export async function networkCall<T>(options: NetworkCallOptions, run: () => Promise<T>): Promise<T> {
  const { host, signal } = options;
  const held = heldHosts.getStore();
  if (held?.get(host)?.live) return run();
  const lane = options.lane ?? currentNetworkLane() ?? defaultLane;
  const pendingMode = lane === 'foreground' ? null : pendingDataMode();
  if (pendingMode) await pendingMode;
  // Before a slot is taken: the request everybody waits for needs one.
  const first = lane === 'background' ? firstAnswer(host) : null;
  if (first) await untilFirstAnswer(host, first, signal);
  refuseWhenPaused(host, lane);
  const release = await acquire(options, lane);
  const lease = { live: true };
  try {
    // Asked after the wait for a slot: a queue built up before the outage must not go out call by call.
    refuseWhenPaused(host, lane);
    signal?.throwIfAborted();
    const wait = takeTurn(host);
    if (wait && lane !== 'foreground') throw new NetworkPausedError(host, 'offline', wait.retryAt);
    const sentAt = Date.now();
    // An abort by the caller says nothing about the host, unless it is a time limit the host had time to answer in.
    const callerLeft = () => signal?.aborted === true && !(isConnectionFailure(signal.reason) && Date.now() - sentAt >= SILENT_AFTER_MS);
    try {
      const result = await heldHosts.run(new Map([...held ?? [], [host, lease]]), run);
      noteAnswered(host);
      return result;
    } catch (error) {
      if (isServerAnswer(error)) noteAnswered(host);
      // An error of ours, such as a missing token, says nothing about the host either.
      else if (isConnectionFailure(error) && !callerLeft()) noteUnreachable(host);
      else releaseTurn(host);
      throw error;
    }
  } finally {
    lease.live = false;
    release();
  }
}

/** Requests running and waiting, for diagnostics. */
export function networkLoad(host: string): { running: number; waiting: number } {
  const load = { running: 0, waiting: 0 };
  for (const kind of [undefined, 'connection', 'program', 'patient'] as const) {
    const slots = slotsByHost.get(slotsKey(host, kind));
    load.running += slots?.running ?? 0;
    load.waiting += slots?.waiting.length ?? 0;
  }
  return load;
}

export function resetNetworkCallsForTests(): void {
  slotsByHost.clear();
  resetFirstAnswerForTests();
  defaultLane = 'background';
}
