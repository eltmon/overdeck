/**
 * PAN-7438: how many automatic requests the dashboard server and its Deacon may send to GitHub.
 *
 * - The first 5 minutes have 20 places, 10 of them kept for live decisions. Background reads leave the last
 *   place for reads to the pulse, because without the pulse everything is unknown.
 * - Afterwards places come back at 12 a minute, at most 12 are held, and none is there at 5:00. So nothing
 *   bursts in minute six, however the start went.
 *
 * Deliberate calls and writes always go. A write takes places, a deliberate call takes none. A refused call
 * takes none either, also while the budget only reports: the log then says what enforcing would do.
 *
 * The budget lives in the server, which outlives its Deacon; the Deacon asks it over IPC (`budget-link.ts`).
 * A process that sets no door (a `pan` command, a peer dashboard) has no budget.
 */
import type { GitHubQuotaCaller, GitHubStartCaller, GitHubStartReport } from '@overdeck/contracts';

import { isDeliberate, type NetworkLane } from '../network/network-call.js';
import type { WireTally } from '../network/wire-count.js';

/** The limit counts and reports; it refuses nothing yet. PAN-7439 switches it on. */
export const GITHUB_BUDGET_ENFORCED = false;

export const START_WINDOW_MS = 5 * 60_000;
export const START_PLACES = 20;
export const START_PLACES_FOR_READS = 10;
/** After the start one place comes back in this time: 12 a minute. */
export const PLACE_RETURNS_MS = 5_000;
export const HELD_PLACES_MAX = 12;
/** After the start, reads leave this many places for decisions and writes. */
export const PLACES_READS_LEAVE = 6;

/** How long the verdict of a call is kept for its `settle`. */
const VERDICT_KEPT_MS = 5 * 60_000;
const MINUTE_MS = 60_000;

export type CallClass = 'deliberate' | 'write' | 'decision' | 'pulse' | 'background';
export type BudgetProcess = 'server' | 'deacon';

/** `id` is `<pid>-<number>`: `settle` finds the verdict of `enter` by it. */
export interface BudgetCall { id: string; caller: GitHubQuotaCaller; class: CallClass; from: BudgetProcess }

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

/** The class of a call; the first match wins. `foreground` without the mark is a read that guards an action. */
export function classOfGitHubCall(caller: GitHubQuotaCaller | undefined, write: boolean, lane: NetworkLane): CallClass {
  if (isDeliberate() || caller === 'agent' || caller === 'cli') return 'deliberate';
  if (write) return 'write';
  return lane === 'foreground' ? 'decision' : lane;
}

/** What `enter` did with a call. */
interface Entered { at: number; inStart: boolean; hasPlace: boolean; counted: number }

const isRead = (kind: CallClass): boolean => kind === 'pulse' || kind === 'background';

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
  #usedByReads = 0;
  /** Places after the start, as the milliseconds they took to come back. Below zero after a call with many pages. */
  #credit = 0;
  #creditAt: number;

  readonly #callers = new Map<string, GitHubStartCaller>();
  #connections = 0;
  #outsideDoor = 0;
  #estimated = false;

  readonly #refusedBefore = new Set<GitHubQuotaCaller>();
  readonly #refusedThisMinute = new Map<GitHubQuotaCaller, { reads: number; decisions: number }>();

  constructor(options: { startedAt: number; enforced?: boolean; log?: (line: string) => void }) {
    this.#startedAt = options.startedAt;
    this.#startEnds = options.startedAt + START_WINDOW_MS;
    this.#creditAt = this.#startEnds;
    this.enforced = options.enforced ?? GITHUB_BUDGET_ENFORCED;
    this.#log = options.log ?? ((line) => console.log(line));
  }

  /** Null: send it. Else the time (ms) before which asking again is pointless. Takes one place when it returns null, except for a deliberate call. */
  enter(call: BudgetCall, now: number = Date.now()): number | null {
    this.processIds.add(Number.parseInt(call.id, 10));
    this.#refill(now);
    this.#forgetOld(now);
    const inStart = now < this.#startEnds;
    const until = this.#refusedUntil(call.class, inStart, now);
    const hasPlace = until === null && call.class !== 'deliberate';
    const isSent = until === null || !this.enforced;
    this.#entered.set(call.id, { at: now, inStart, hasPlace, counted: isSent ? 1 : 0 });
    if (until !== null) this.#noteRefusal(call, inStart, now);
    if (hasPlace) this.#take(call.class, 1, inStart);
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
    if (entered.hasPlace) this.#take(call.class, more, more < 0 ? inStart : now < this.#startEnds);
    if (!inStart) return;
    this.#count(call, more);
    this.#row(call).connections += sent.connections;
    this.#connections += sent.connections;
    this.#estimated ||= sent.estimated;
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
    const sum = (field: 'automatic' | 'decisions' | 'writes' | 'deliberate' | 'refused') => callers.reduce((total, row) => total + row[field], 0);
    return {
      startedAt: this.#startedAt,
      endedAt: now >= this.#startEnds ? this.#startEnds : null,
      limit: START_PLACES,
      enforced: this.enforced,
      automatic: sum('automatic'),
      decisions: sum('decisions'),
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
    if (kind === 'deliberate' || kind === 'write') return null;
    const spare = kind === 'background' ? 1 : 0;
    if (inStart) {
      const free = START_PLACES - this.#used;
      if ((isRead(kind) ? Math.min(free, START_PLACES_FOR_READS - this.#usedByReads) : free) > spare) return null;
    }
    const needed = ((isRead(kind) ? PLACES_READS_LEAVE + spare : 0) + 1) * PLACE_RETURNS_MS;
    if (inStart) return this.#startEnds + needed - this.#credit;
    return this.#credit >= needed ? null : now + needed - this.#credit;
  }

  /** Takes places, or gives them back when `count` is negative. */
  #take(kind: CallClass, count: number, inStart: boolean): void {
    if (inStart) {
      this.#used += count;
      if (isRead(kind)) this.#usedByReads += count;
      return;
    }
    this.#credit = Math.min(HELD_PLACES_MAX * PLACE_RETURNS_MS, this.#credit - count * PLACE_RETURNS_MS);
  }

  #row({ caller, from }: BudgetCall): GitHubStartCaller {
    const key = `${from} ${caller}`;
    let row = this.#callers.get(key);
    if (!row) {
      row = { caller, from, automatic: 0, decisions: 0, writes: 0, deliberate: 0, connections: 0, refused: 0 };
      this.#callers.set(key, row);
    }
    return row;
  }

  #count(call: BudgetCall, requests: number): void {
    const row = this.#row(call);
    if (call.class === 'deliberate') {
      row.deliberate += requests;
      return;
    }
    row.automatic += requests;
    if (call.class === 'decision') row.decisions += requests;
    if (call.class === 'write') row.writes += requests;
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
    const counts = this.#refusedThisMinute.get(call.caller) ?? { reads: 0, decisions: 0 };
    counts[isRead(call.class) ? 'reads' : 'decisions'] += 1;
    this.#refusedThisMinute.set(call.caller, counts);
  }

  #whyFull(kind: CallClass, inStart: boolean): string {
    if (inStart && isRead(kind) && this.#used < START_PLACES - 1) return `${this.#usedByReads} of ${START_PLACES_FOR_READS} places for reads are used`;
    if (inStart) return `${this.#used} of ${START_PLACES} places are used`;
    const free = Math.max(0, Math.floor(this.#credit / PLACE_RETURNS_MS));
    return `${free} of ${HELD_PLACES_MAX} places are free${isRead(kind) ? `, and reads leave ${PLACES_READS_LEAVE}` : ''}`;
  }

  #logAtEndOfMinute(now: number): void {
    const elapsed = Math.max(0, now - this.#startedAt);
    const minute = Math.floor(elapsed / MINUTE_MS) + 1;
    setTimeout(() => {
      const callers = [...this.#refusedThisMinute]
        .map(([caller, { reads, decisions }]) => ({ caller, total: reads + decisions, parts: [part(reads, 'read'), part(decisions, 'decision')].filter(Boolean).join(', ') }))
        .sort((a, b) => b.total - a.total)
        .map(({ caller, total, parts }) => `${caller} ${total} (${parts})`);
      this.#refusedThisMinute.clear();
      this.#log(`[github-budget] minute ${minute}: ${this.enforced ? 'refused' : 'would have refused'} ${callers.join(', ')}`);
    }, minute * MINUTE_MS - elapsed).unref?.();
  }
}

function part(count: number, name: string): string {
  return count === 0 ? '' : `${count} ${name}${count === 1 ? '' : 's'}`;
}

function sinceStart(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
