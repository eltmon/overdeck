/**
 * PAN-7438: how often the dashboard server and its Deacon may look at GitHub on their own.
 *
 * - The first 5 minutes have 20 places. Background reads leave one to the pulse for each minute that is still to come,
 *   because without the pulse everything is unknown (PAN-7648).
 * - Afterwards places come back at 12 a minute, and at most 12 are held. What the start did not use is there at 5:00, as
 *   an advance: the next ones come later for it. So nothing bursts in minute six, however the start went.
 *
 * Only looks take places and can be refused (PAN-7520). What a person or an agent asked for, a write, and the reads of
 * a piece of work (`event.ts`) always go and take none: how much work there is, nobody can choose. A live read without
 * an event is a look. A look that somebody waits for goes out without a place when none is left. A refused look takes no
 * place either. Its caller is told when to come back (`second-try.ts`).
 *
 * The budget lives in the server, which outlives its Deacon; the Deacon asks it over IPC (`budget-link.ts`).
 * A process that sets no door (a `pan` command, a peer dashboard) has no budget.
 */
import type { GitHubLooks, GitHubQuotaCaller, GitHubStartCaller, GitHubStartReport } from '@overdeck/contracts';

import { isDeliberate, type NetworkLane } from '../network/network-call.js';
import type { WireTally } from '../network/wire-count.js';
import { LookPeriods, type MissingLook } from './look-periods.js';

/** Since PAN-7499 the limit acts. No setting changes that. A budget that only counts is left for tests and old records. */
export const GITHUB_BUDGET_ENFORCED = true;

export const START_WINDOW_MS = 5 * 60_000;
export const START_PLACES = 20;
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
/** A second try comes up to 5 seconds after the time it was told (`second-try.ts`). */
const TOLD_KEPT_MS = 5_000;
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
interface Entered { at: number; inStart: boolean; hasPlace: boolean; counted: number; class: CallClass; period: ReturnType<LookPeriods['at']>; missing: MissingLook | null }

const isLook = (kind: CallClass): kind is 'pulse' | 'background' => kind === 'pulse' || kind === 'background';

export class GitHubBudget implements BudgetDoor {
  readonly from = 'server';
  readonly enforced: boolean;
  /** The server and every Deacon that used this budget. */
  readonly processIds = new Set<number>([process.pid]);
  readonly #startedAt: number;
  readonly #startEnds: number;
  readonly #places: number;
  readonly #log: (line: string) => void;
  readonly #entered = new Map<string, Entered>();

  /** Places taken in the start. */
  #used = 0;
  /** The last minute of the start in which a pulse was made, counted from the end: 5 is the first. */
  #pulseMinute = 0;
  readonly #looks: LookPeriods;
  #tryAgain: { at: number; timer: NodeJS.Timeout } | null = null;
  /** Whether the places that the start did not use were handed over. */
  #isHandedOver = false;
  /** Places after the start, as the milliseconds they took to come back. Below zero after a call with many pages. */
  #credit = 0;
  #creditAt: number;

  readonly #callers = new Map<string, GitHubStartCaller>();
  #connections = 0;
  #outsideDoor = 0;
  #estimated = false;

  /** When each waiting background caller was told to come back, by process and caller. */
  readonly #told = new Map<string, number>();
  readonly #refusedBefore = new Set<GitHubQuotaCaller>();
  readonly #refusedThisMinute = new Map<GitHubQuotaCaller, number>();

  /** `enforced` and `places` are for tests. */
  constructor(options: { startedAt: number; enforced?: boolean; places?: number; log?: (line: string) => void }) {
    this.#places = options.places ?? START_PLACES;
    this.#startedAt = options.startedAt;
    this.#startEnds = options.startedAt + START_WINDOW_MS;
    this.#creditAt = this.#startEnds;
    this.#looks = new LookPeriods(options.startedAt, this.#startEnds);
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
    const until = call !== asked || full === null ? null : this.#ownTime(call, full, now);
    const hasPlace = until === null && isLook(call.class);
    const isSent = until === null || !this.enforced;
    const period = this.#looks.at(now);
    const missing = until !== null && isLook(call.class) ? this.#looks.refuse(call, call.class, now, this.enforced ? null : until) : null;
    this.#entered.set(call.id, { at: now, inStart, hasPlace, counted: isSent ? 1 : 0, class: call.class, period, missing });
    if (isLook(call.class)) this.#looks.want(period, call, 1);
    if (until !== null) this.#noteRefusal(call, inStart, now);
    if (missing) this.#armTryAgain(now);
    if (hasPlace) {
      this.#told.delete(`${call.from} ${call.caller}`);
      if (call.class === 'pulse' && inStart) this.#pulseMinute = this.#keptForPulse(now);
      this.#take(1, inStart);
      this.#looks.placed(call, now);
    }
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
    if (isLook(entered.class) && entered.counted > 0) {
      this.#looks.want(entered.period, call, more);
      if (entered.missing) this.#looks.resize(entered.missing, more);
      if (entered.missing && inStart && sent.requests === 0) this.#row(call).refused -= 1;
    }
    // A place of the start does not come back as one of the time after it.
    const placedAt = entered.hasPlace ? entered.at : entered.missing?.placedAt ?? null;
    if (placedAt !== null) this.#take(more, (more < 0 ? placedAt : now) < this.#startEnds);
    if (!inStart) return;
    this.#count({ ...call, class: entered.class }, more);
    this.#row(call).connections += sent.connections;
    this.#connections += sent.connections;
    this.#estimated ||= sent.estimated;
  }

  /** Places that a background look would find now. */
  freePlaces(now: number = Date.now()): number {
    if (now < this.#startEnds) return Math.max(0, this.#places - this.#keptForPulse(now) - this.#used);
    this.#refill(now);
    return Math.max(0, Math.floor(this.#credit / PLACE_RETURNS_MS) - PLACES_FOR_PULSE);
  }

  /** Requests and connections that did not pass the door. */
  outside(sent: WireTally, now: number = Date.now()): void {
    if (now >= this.#startEnds) return;
    this.#outsideDoor += sent.requests;
    this.#connections += sent.connections;
  }

  /** The number of the period: 0 is the start, 1 the first hour after it. */
  period(now: number = Date.now()): number {
    return this.#looks.indexAt(now);
  }

  /** Null for a period that has not begun, or is more than 3 hours over. */
  looks(period: number, now: number = Date.now()): GitHubLooks | null {
    return this.#looks.report(period, now);
  }

  report(now: number = Date.now()): GitHubStartReport {
    const callers = [...this.#callers.values()].map((row) => ({ ...row }))
      .sort((a, b) => b.automatic - a.automatic || b.deliberate - a.deliberate || a.caller.localeCompare(b.caller));
    const sum = (field: 'automatic' | 'work' | 'writes' | 'deliberate' | 'refused') => callers.reduce((total, row) => total + (row[field] ?? 0), 0);
    const looks = this.#looks.report(0, now);
    return {
      startedAt: this.#startedAt,
      endedAt: now >= this.#startEnds ? this.#startEnds : null,
      limit: this.#places,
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
      ...(looks ? { looks } : {}),
    };
  }

  /** One for each minute of the start that is still to come. */
  #keptForPulse(now: number): number {
    return Math.ceil((this.#startEnds - now) / MINUTE_MS);
  }

  /**
   * While the limit only counts nobody asks again, so this works out what would come of it: when a place was free for it.
   * One timer, for the next one.
   */
  #armTryAgain(now: number): void {
    const next = this.#looks.nextTry();
    if (next === null || (this.#tryAgain && this.#tryAgain.at <= next)) return;
    if (this.#tryAgain) clearTimeout(this.#tryAgain.timer);
    const timer = setTimeout(() => {
      this.#tryAgain = null;
      this.#tryDue(Date.now());
    }, Math.max(0, next - now));
    timer.unref?.();
    this.#tryAgain = { at: next, timer };
  }

  #tryDue(now: number): void {
    this.#refill(now);
    for (const look of this.#looks.due(now)) {
      const inStart = now < this.#startEnds;
      // Its caller has its answer and does not come back, so without a further try the gap would run to the end of the hour (PAN-7743).
      look.tryAt = this.#refusedUntil(look.class, inStart, now);
      if (look.tryAt !== null) continue;
      this.#take(look.requests, inStart);
      this.#looks.placed(look, now, look);
    }
    this.#armTryAgain(now);
  }

  #refill(now: number): void {
    if (!this.#isHandedOver && now >= this.#startEnds) {
      this.#isHandedOver = true;
      this.#credit = Math.min(HELD_PLACES_MAX, Math.max(0, this.#places - this.#used)) * PLACE_RETURNS_MS;
      this.#creditAt = this.#startEnds + this.#credit;
    }
    if (now <= this.#creditAt) return;
    this.#credit = Math.min(HELD_PLACES_MAX * PLACE_RETURNS_MS, this.#credit + now - this.#creditAt);
    this.#creditAt = now;
  }

  #refusedUntil(kind: CallClass, inStart: boolean, now: number): number | null {
    if (!isLook(kind)) return null;
    const left = this.#places - this.#used;
    if (inStart && left > (kind === 'background' ? this.#keptForPulse(now) : 0)) return null;
    if (inStart) {
      // The next full minute frees a place when the pulse of this one was made and the others need fewer than there are.
      // Else each pulse to come takes its place, and none is free before the end (PAN-7499). A look is refused only with at
      // most one place for each minute, so with an older pulse there are always too few.
      const isFreeNext = kind === 'background' && this.#pulseMinute > 1 && left >= this.#pulseMinute;
      return isFreeNext ? this.#startEnds - (this.#pulseMinute - 1) * MINUTE_MS : this.#firstAfterStart(kind);
    }
    const needed = ((kind === 'background' ? PLACES_FOR_PULSE : 0) + 1) * PLACE_RETURNS_MS;
    // Before `creditAt` nothing comes back: the start used the advance.
    return this.#credit >= needed ? null : Math.max(now, this.#creditAt) + needed - this.#credit;
  }

  /**
   * The time for this caller: `first`, or when a place comes back after those that others were told. With one time for
   * all, they come back together for one place, and the rest is refused again (PAN-7668).
   */
  #ownTime(call: BudgetCall, first: number, now: number): number {
    if (call.class !== 'background') return first;
    const key = `${call.from} ${call.caller}`;
    const before = this.#told.get(key) ?? 0;
    if (before >= Math.max(first, now)) return before;
    this.#told.delete(key);
    let at = first;
    // Who did not come at its time, nor within the seconds that a second try may be late, holds no place any more.
    for (const told of this.#told.values()) if (told >= now - TOLD_KEPT_MS) at = Math.max(at, told < this.#startEnds ? this.#firstAfterStart('background') : told + PLACE_RETURNS_MS);
    this.#told.set(key, at);
    return at;
  }

  /** The first place that comes back is for the pulse, which may have waited too, and a background look leaves one more. */
  #firstAfterStart(kind: CallClass): number {
    return this.#startEnds + (kind === 'background' ? PLACES_FOR_PULSE + 2 : 1) * PLACE_RETURNS_MS;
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
      this.#log(`[github-budget] ${sinceStart(now - this.#startedAt)} after the start: ${call.caller} ${this.enforced ? 'was' : 'would be'} refused (${this.#whyFull(call.class, inStart, now)})`);
    }
    if (this.#refusedThisMinute.size === 0) this.#logAtEndOfMinute(now);
    this.#refusedThisMinute.set(call.caller, (this.#refusedThisMinute.get(call.caller) ?? 0) + 1);
  }

  #whyFull(kind: CallClass, inStart: boolean, now: number): string {
    const left = kind === 'background' ? `, and background reads leave ${inStart ? this.#keptForPulse(now) : PLACES_FOR_PULSE} to the pulse` : '';
    if (inStart) return `${this.#used} of ${this.#places} places are used${left}`;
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
