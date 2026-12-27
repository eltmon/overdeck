/**
 * PAN-7438: how often the dashboard server and its Deacon may look at GitHub on their own.
 *
 * - The first 5 minutes have 20 places. Background reads leave 5 of them to the pulse, because without the pulse
 *   everything is unknown.
 * - Afterwards places come back at 12 a minute, at most 12 are held, and none is there at 5:00. So nothing
 *   bursts in minute six, however the start went.
 *
 * Only looks take places and can be refused (PAN-7520). What a person or an agent asked for, a write, and the reads of
 * a piece of work (`event.ts`) always go and take none: how much work there is, nobody can choose. A live read without
 * an event is a look. A look that somebody waits for goes out without a place when none is left. A refused look takes no place either, also while the budget only reports: the log then says
 * what enforcing would do.
 *
 * The budget lives in the server, which outlives its Deacon; the Deacon asks it over IPC (`budget-link.ts`).
 * A process that sets no door (a `pan` command, a peer dashboard) has no budget.
 */
import type { GitHubQuotaCaller, GitHubStartCaller, GitHubStartReport } from '@overdeck/contracts';

import { isDeliberate, type NetworkLane } from '../network/network-call.js';
import type { WireTally } from '../network/wire-count.js';

/** The limit counts and reports; it refuses nothing yet. PAN-7499 switches it on. */
export const GITHUB_BUDGET_ENFORCED = false;

export const START_WINDOW_MS = 5 * 60_000;
export const START_PLACES = 20;
/** So many of them background reads leave to the pulse. */
export const START_PLACES_FOR_PULSE = 5;
/** After the start one place comes back in this time: 12 a minute. */
export const PLACE_RETURNS_MS = 5_000;
export const HELD_PLACES_MAX = 12;
/** After the start, background reads leave this many places to the pulse. */
export const PLACES_FOR_PULSE = 1;

/** How long the verdict of a call is kept for its `settle`. */
const VERDICT_KEPT_MS = 5 * 60_000;
const MINUTE_MS = 60_000;

export type CallClass = 'deliberate' | 'write' | 'work' | 'pulse' | 'background';
export type BudgetProcess = 'server' | 'deacon';

/**
 * `id` is `<pid>-<number>`: `settle` finds the verdict of `enter` by it. `waitedFor`: a look that goes out as asked for
 * when no place is left, because somebody waits for what it brings (PAN-7570).
 */
export interface BudgetCall { id: string; caller: GitHubQuotaCaller; class: CallClass; from: BudgetProcess; waitedFor?: boolean }

/** What the door asks. */
export interface BudgetDoor {
  /** The process the calls of this door come from. */
  readonly from: BudgetProcess;
  /** False: the door asks, and sends whatever the answer. */
  readonly enforced: boolean;
  /** Null: send it. Else the time (ms) before which asking again is pointless. */
  enter(call: BudgetCall): Promise<number | null> | number | null;
  /** What the call really sent. */
  settle(call: BudgetCall, sent: WireTally): void;
}

let budgetDoor: BudgetDoor | null = null;
let lastCallId = 0;

/** `null` (the default) means that this process has no budget. */
export function setGitHubBudgetDoor(door: BudgetDoor | null): void {
  budgetDoor = door;
}

export function gitHubBudgetDoor(): BudgetDoor | null {
  return budgetDoor;
}

export function nextBudgetCallId(): string {
  lastCallId += 1;
  return `${process.pid}-${lastCallId}`;
}

/** The class of a call; the first match wins. A live read that names no work is a look like any other. */
export function classOfGitHubCall(caller: GitHubQuotaCaller | undefined, write: boolean, lane: NetworkLane, isWork: boolean): CallClass {
  if (isDeliberate() || caller === 'agent' || caller === 'cli') return 'deliberate';
  if (write) return 'write';
  if (isWork) return 'work';
  return lane === 'pulse' ? 'pulse' : 'background';
}

/** What `enter` did with a call. */
interface Entered { at: number; inStart: boolean; hasPlace: boolean; counted: number; class: CallClass }

const isLook = (kind: CallClass): boolean => kind === 'pulse' || kind === 'background';

export class GitHubBudget implements BudgetDoor {
  readonly from = 'server';
  readonly enforced: boolean;
  /** The server and every Deacon that used this budget. */
  readonly processIds = new Set<number>([process.pid]);
  readonly #startedAt: number;
  readonly #startEnds: number;
  readonly #log: (line: string) => void;
  readonly #entered = new Map<string, Entered>();

  /** Places taken in the start. */
  #used = 0;
  /** Places after the start, as the milliseconds they took to come back. Below zero after a call with many pages. */
  #credit = 0;
  #creditAt: number;

  readonly #callers = new Map<string, GitHubStartCaller>();
  #connections = 0;
  #outsideDoor = 0;
  #estimated = false;

  readonly #refusedBefore = new Set<GitHubQuotaCaller>();
  readonly #refusedThisMinute = new Map<GitHubQuotaCaller, number>();

  constructor(options: { startedAt: number; enforced?: boolean; log?: (line: string) => void }) {
    this.#startedAt = options.startedAt;
    this.#startEnds = options.startedAt + START_WINDOW_MS;
    this.#creditAt = this.#startEnds;
    this.enforced = options.enforced ?? GITHUB_BUDGET_ENFORCED;
    this.#log = options.log ?? ((line) => console.log(line));
  }

  /** Null: send it. Else the time (ms) before which asking again is pointless. A look takes one place when it returns null. */
  enter(asked: BudgetCall, now: number = Date.now()): number | null {
    this.processIds.add(Number.parseInt(asked.id, 10));
    this.#refill(now);
    this.#forgetOld(now);
    const inStart = now < this.#startEnds;
    const full = this.#refusedUntil(asked.class, inStart, now);
    const call: BudgetCall = full !== null && asked.waitedFor ? { ...asked, class: 'deliberate' } : asked;
    const until = call === asked ? full : null;
    const hasPlace = until === null && isLook(call.class);
    const isSent = until === null || !this.enforced;
    this.#entered.set(call.id, { at: now, inStart, hasPlace, counted: isSent ? 1 : 0, class: call.class });
    if (until !== null) this.#noteRefusal(call, inStart, now);
    if (hasPlace) this.#take(1, inStart);
    if (isSent && inStart) this.#count(call, 1);
    return until;
  }

  /** What it really sent. More than one takes the rest of the places; none gives the place back. */
  settle(call: BudgetCall, sent: WireTally, now: number = Date.now()): void {
    this.#refill(now);
    const entered = this.#entered.get(call.id);
    if (!entered) return;
    this.#entered.delete(call.id);
    const { inStart } = entered;
    const more = sent.requests - entered.counted;
    // A place of the start does not come back as one of the time after it.
    if (entered.hasPlace) this.#take(more, more < 0 ? inStart : now < this.#startEnds);
    if (!inStart) return;
    this.#count({ ...call, class: entered.class }, more);
    this.#row(call).connections += sent.connections;
    this.#connections += sent.connections;
    this.#estimated ||= sent.estimated;
  }

  /** Places that a background look would find now. */
  freePlaces(now: number = Date.now()): number {
    if (now < this.#startEnds) return Math.max(0, START_PLACES - START_PLACES_FOR_PULSE - this.#used);
    this.#refill(now);
    return Math.max(0, Math.floor(this.#credit / PLACE_RETURNS_MS) - PLACES_FOR_PULSE);
  }

  /** Requests and connections that did not pass the door. */
  outside(sent: WireTally, now: number = Date.now()): void {
    if (now >= this.#startEnds) return;
    this.#outsideDoor += sent.requests;
    this.#connections += sent.connections;
  }

  report(now: number = Date.now()): GitHubStartReport {
    const callers = [...this.#callers.values()].map((row) => ({ ...row }))
      .sort((a, b) => b.automatic - a.automatic || b.deliberate - a.deliberate || a.caller.localeCompare(b.caller));
    const sum = (field: 'automatic' | 'work' | 'writes' | 'deliberate' | 'refused') => callers.reduce((total, row) => total + (row[field] ?? 0), 0);
    return {
      startedAt: this.#startedAt,
      endedAt: now >= this.#startEnds ? this.#startEnds : null,
      limit: START_PLACES,
      enforced: this.enforced,
      automatic: sum('automatic'),
      work: sum('work'),
      writes: sum('writes'),
      deliberate: sum('deliberate'),
      connections: this.#connections,
      refused: sum('refused'),
      outsideDoor: this.#outsideDoor,
      otherCommands: null,
      estimated: this.#estimated,
      callers,
    };
  }

  #refill(now: number): void {
    if (now <= this.#creditAt) return;
    this.#credit = Math.min(HELD_PLACES_MAX * PLACE_RETURNS_MS, this.#credit + now - this.#creditAt);
    this.#creditAt = now;
  }

  #refusedUntil(kind: CallClass, inStart: boolean, now: number): number | null {
    if (!isLook(kind)) return null;
    if (inStart && START_PLACES - this.#used > (kind === 'background' ? START_PLACES_FOR_PULSE : 0)) return null;
    const needed = ((kind === 'background' ? PLACES_FOR_PULSE : 0) + 1) * PLACE_RETURNS_MS;
    if (inStart) return this.#startEnds + needed - this.#credit;
    return this.#credit >= needed ? null : now + needed - this.#credit;
  }

  /** Takes places, or gives them back when `count` is negative. */
  #take(count: number, inStart: boolean): void {
    if (inStart) {
      this.#used += count;
      return;
    }
    this.#credit = Math.min(HELD_PLACES_MAX * PLACE_RETURNS_MS, this.#credit - count * PLACE_RETURNS_MS);
  }

  #row({ caller, from }: BudgetCall): GitHubStartCaller {
    const key = `${from} ${caller}`;
    let row = this.#callers.get(key);
    if (!row) {
      row = { caller, from, automatic: 0, work: 0, writes: 0, deliberate: 0, connections: 0, refused: 0 };
      this.#callers.set(key, row);
    }
    return row;
  }

  #count(call: BudgetCall, requests: number): void {
    const row = this.#row(call);
    if (call.class === 'deliberate') row.deliberate += requests;
    else if (call.class === 'write') row.writes += requests;
    else if (call.class === 'work') row.work = (row.work ?? 0) + requests;
    else row.automatic += requests;
  }

  #forgetOld(now: number): void {
    // In the order they came, so the first young one ends the search.
    for (const [id, { at }] of this.#entered) {
      if (now - at < VERDICT_KEPT_MS) return;
      this.#entered.delete(id);
    }
  }

  /** One line for a caller's first refusal, then one line a minute: a start today would write hundreds. */
  #noteRefusal(call: BudgetCall, inStart: boolean, now: number): void {
    if (inStart) this.#row(call).refused += 1;
    if (!this.#refusedBefore.has(call.caller)) {
      this.#refusedBefore.add(call.caller);
      this.#log(`[github-budget] ${sinceStart(now - this.#startedAt)} after the start: ${call.caller} ${this.enforced ? 'was' : 'would be'} refused (${this.#whyFull(call.class, inStart)})`);
    }
    if (this.#refusedThisMinute.size === 0) this.#logAtEndOfMinute(now);
    this.#refusedThisMinute.set(call.caller, (this.#refusedThisMinute.get(call.caller) ?? 0) + 1);
  }

  #whyFull(kind: CallClass, inStart: boolean): string {
    const left = kind === 'background' ? `, and background reads leave ${inStart ? START_PLACES_FOR_PULSE : PLACES_FOR_PULSE} to the pulse` : '';
    if (inStart) return `${this.#used} of ${START_PLACES} places are used${left}`;
    return `${Math.max(0, Math.floor(this.#credit / PLACE_RETURNS_MS))} of ${HELD_PLACES_MAX} places are free${left}`;
  }

  #logAtEndOfMinute(now: number): void {
    const elapsed = Math.max(0, now - this.#startedAt);
    const minute = Math.floor(elapsed / MINUTE_MS) + 1;
    setTimeout(() => {
      const callers = [...this.#refusedThisMinute]
        .sort(([, a], [, b]) => b - a)
        .map(([caller, count]) => `${caller} ${count}`);
      this.#refusedThisMinute.clear();
      this.#log(`[github-budget] minute ${minute}: ${this.enforced ? 'refused' : 'would have refused'} ${callers.join(', ')}`);
    }, minute * MINUTE_MS - elapsed).unref?.();
  }
}

function sinceStart(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
