/**
 * PAN-7396 (FR-9): a start in low-data mode does not resume agents, rebuild
 * workspace stacks or download by itself. What it held waits for the operator.
 *
 * The dashboard decides once, at its start, when the data mode is known
 * (`beginStartHold`), and gives the decision to the Deacon child it forks. It
 * is a latch, not a reading of the data mode: leaving low-data mode launches nothing.
 *
 * Automatic paths ask `heldAtStart` right before they would act, after their
 * own pauses and gates. What the operator starts by hand never asks. Releasing
 * the hold only opens the latch: the same automatic paths then run as usual.
 *
 * A start without any network holds too: what it resumed would only fail, or all
 * start at once on a hotspot that comes up later. `network-boot.ts` releases
 * that hold by itself when a normal link appears.
 *
 * The state is in memory. A new start decides again.
 */
import type { HeldStart, HeldStartItem } from '@overdeck/contracts';

/** How the dashboard passes its decision to the Deacon child. */
export const START_HOLD_ENV = 'OVERDECK_START_HOLD';

interface Held {
  item: HeldStartItem;
  /** Runs once at the release; a path that asks again by itself has none. */
  run: (() => void) | null;
}

interface Hold {
  since: number;
  reason: string;
  held: Map<string, Held>;
  /** What the Deacon child reported with its last patrol. */
  reported: HeldStartItem[];
}

let hold: Hold | null = null;
/** Keys asked about since the running patrol began; null outside one. */
let askedInPass: Set<string> | null = null;
const releaseListeners = new Set<() => void>();

const keyOf = (item: HeldStartItem): string => `${item.kind}:${item.id}`;

export function beginStartHold(reason: string, since: number = Date.now()): void {
  hold ??= { since, reason, held: new Map(), reported: [] };
}

/** The start had no network; now the link is known. */
export function setStartHoldReason(reason: string): void {
  if (hold) hold.reason = reason;
}

export function isStartHeld(): boolean {
  return hold !== null;
}

/**
 * True when `item` must not start now; it is then listed for the operator.
 * `begunAt` is when the work began (a launch, a review request): work that
 * began after this start is not what the start would resume, so it is not held.
 */
export function heldAtStart(item: HeldStartItem, begunAt: number | null = null): boolean {
  if (hold === null || (begunAt !== null && begunAt > hold.since)) return false;
  const key = keyOf(item);
  hold.held.set(key, { item, run: null });
  askedInPass?.add(key);
  return true;
}

/** Run `action` now, or once the operator releases the hold. For work a start does exactly once. */
export function runUnlessHeld(item: HeldStartItem, action: () => void): void {
  if (hold === null) action();
  else hold.held.set(keyOf(item), { item, run: action });
}

/** Around one patrol: what it did not ask about again is no longer waiting (resumed by hand, closed, merged). */
export async function heldStartPass<T>(patrol: () => Promise<T>): Promise<T> {
  const asked = new Set<string>();
  askedInPass = asked;
  try {
    const result = await patrol();
    for (const [key, { run }] of hold?.held ?? []) if (run === null && !asked.has(key)) hold!.held.delete(key);
    return result;
  } finally {
    if (askedInPass === asked) askedInPass = null;
  }
}

export function setReportedHeldItems(items: readonly HeldStartItem[]): void {
  if (hold) hold.reported = [...items];
}

export function heldStart(): HeldStart | null {
  if (hold === null) return null;
  const items = new Map([...hold.held.values()].map(({ item }) => item).concat(hold.reported).map((item) => [keyOf(item), item]));
  return { since: hold.since, reason: hold.reason, items: [...items.values()] };
}

/** Called once when the hold is released. Returns the unsubscribe function. */
export function onStartHoldReleased(listener: () => void): () => void {
  releaseListeners.add(listener);
  return () => { releaseListeners.delete(listener); };
}

/** Open the latch. Null when nothing was held, so a second call does nothing. */
export function releaseStartHold(): HeldStart | null {
  const released = heldStart();
  const waiting = [...hold?.held.values() ?? []];
  if (released === null) return null;
  hold = null;
  for (const { item, run } of waiting) {
    try {
      run?.();
    } catch (error) {
      console.error(`[start-hold] ${item.label} failed:`, error);
    }
  }
  for (const listener of releaseListeners) listener();
  return released;
}

/** The decision for a Deacon child forked now; undefined while nothing is held. */
export function startHoldForChild(): string | undefined {
  return hold === null ? undefined : JSON.stringify({ since: hold.since, reason: hold.reason });
}

/** Take the dashboard's decision over, and out of the environment, so no agent inherits it. */
export function adoptStartHoldFromParent(env: NodeJS.ProcessEnv = process.env): void {
  const passed = env[START_HOLD_ENV];
  delete env[START_HOLD_ENV];
  if (!passed) return;
  try {
    const { since, reason } = JSON.parse(passed) as { since?: unknown; reason?: unknown };
    beginStartHold(typeof reason === 'string' ? reason : 'low-data mode', typeof since === 'number' ? since : Date.now());
  } catch {
    beginStartHold('low-data mode');
  }
}

export function resetStartHoldForTests(): void {
  hold = null;
  askedInPass = null;
  releaseListeners.clear();
}
