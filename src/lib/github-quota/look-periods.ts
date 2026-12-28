/**
 * PAN-7648: how many looks Overdeck wanted to make, how many had a place, and how long one was missing, for the start
 * and for each hour after it. `budget.ts` decides about the places and tells this.
 *
 * A gap runs from a refusal to the next place of the same caller in the same process: that look brings what was
 * missing, or something newer. It belongs to the period of the refusal.
 */
import type { GitHubLooks, GitHubLooksCaller, GitHubQuotaCaller } from '@overdeck/contracts';

const HOUR_MS = 60 * 60_000;
/** The start and the hours that a report can still ask for. */
const PERIODS_KEPT = 4;

/** `gaps`: the refused looks whose gap is over, with how long it was. */
interface Period { index: number; callers: Map<string, GitHubLooksCaller>; notMade: number; gaps: Map<MissingLook, number> }
export interface Asker { caller: GitHubQuotaCaller; from: 'server' | 'deacon' }

/** A look that found no place. */
export interface MissingLook extends Asker {
  readonly class: 'pulse' | 'background';
  readonly since: number;
  /** When it is tried again; null when it found its place, or its caller does it. */
  tryAt: number | null;
  /** What it sent all the same, while the limit only counts. */
  requests: number;
  /** When it found its place at a later try; null while it was not made. */
  placedAt: number | null;
  readonly period: Period;
}

const keyOf = ({ from, caller }: Asker): string => `${from} ${caller}`;

export class LookPeriods {
  readonly #periods: Period[] = [];
  readonly #missing = new Set<MissingLook>();

  constructor(readonly startedAt: number, readonly startEnds: number) {}

  /** 0 is the start, 1 the first hour after it. */
  indexAt(now: number): number {
    return now < this.startEnds ? 0 : 1 + Math.floor((now - this.startEnds) / HOUR_MS);
  }

  at(now: number): Period {
    const index = this.indexAt(now);
    let period = this.#periods.find((one) => one.index === index);
    if (!period) {
      this.#periods.push(period = { index, callers: new Map(), notMade: 0, gaps: new Map() });
      if (this.#periods.length > PERIODS_KEPT) this.#periods.shift();
    }
    return period;
  }

  /** `requests` can be negative: a look that sent nothing was none. */
  want(period: Period, asker: Asker, requests: number): void {
    this.#row(period, asker).wanted += requests;
  }

  refuse(asker: Asker, kind: MissingLook['class'], now: number, tryAt: number | null): MissingLook {
    const period = this.at(now);
    this.#row(period, asker).refused += 1;
    period.notMade += 1;
    const look: MissingLook = { caller: asker.caller, from: asker.from, class: kind, since: now, tryAt, requests: 1, placedAt: null, period };
    this.#missing.add(look);
    return look;
  }

  /** A refused look turned out to need more requests, or none. */
  resize(look: MissingLook, more: number): void {
    look.requests += more;
    if (look.placedAt === null) look.period.notMade += more;
    if (look.requests > 0) return;
    // It sent nothing, so it was none (PAN-7653), and nothing was missing, also when it was given a place meanwhile.
    this.#missing.delete(look);
    look.period.gaps.delete(look);
    this.#row(look.period, look).refused -= 1;
  }

  /** The caller has a place: nothing of it is missing any more. `made`: the refused look itself has it. */
  placed(asker: Asker, now: number, made: MissingLook | null = null): void {
    if (made) {
      made.placedAt = now;
      made.period.notMade -= made.requests;
    }
    for (const look of this.#missing) {
      if (look !== made && keyOf(look) !== keyOf(asker)) continue;
      look.period.gaps.set(look, now - look.since);
      this.#missing.delete(look);
    }
  }

  /** Those to be tried again now, the oldest first. */
  due(now: number): MissingLook[] {
    return [...this.#missing].filter(({ tryAt }) => tryAt !== null && tryAt <= now);
  }

  nextTry(): number | null {
    const times = [...this.#missing].flatMap(({ tryAt }) => tryAt ?? []);
    return times.length === 0 ? null : Math.min(...times);
  }

  /** Null for a period that has not begun, or is long over. */
  report(index: number, now: number): GitHubLooks | null {
    const current = this.indexAt(now);
    if (index < 0 || index > current || index <= current - PERIODS_KEPT) return null;
    const period = this.#periods.find((one) => one.index === index);
    const callers = new Map([...period?.callers ?? []].map(([key, row]) => [key, { ...row }]));
    const still = [...this.#missing].flatMap((look): Array<[MissingLook, number]> => (look.period === period ? [[look, now - look.since]] : []));
    for (const [look, gapMs] of [...period?.gaps ?? [], ...still]) {
      const row = callers.get(keyOf(look));
      if (row) row.longestGapMs = Math.max(row.longestGapMs, gapMs);
    }
    const rows = [...callers.values()].filter(({ wanted, refused }) => wanted > 0 || refused > 0).sort((a, b) => b.wanted - a.wanted || a.caller.localeCompare(b.caller));
    const longest = rows.reduce<GitHubLooksCaller | null>((most, row) => (row.longestGapMs > (most?.longestGapMs ?? 0) ? row : most), null);
    const wanted = rows.reduce((sum, row) => sum + row.wanted, 0);
    const startedAt = index === 0 ? this.startedAt : this.startEnds + (index - 1) * HOUR_MS;
    return {
      startedAt, endedAt: index < current ? this.startEnds + index * HOUR_MS : null,
      wanted, made: wanted - (period?.notMade ?? 0), refused: rows.reduce((sum, row) => sum + row.refused, 0),
      longestGapMs: longest?.longestGapMs ?? 0, longestGapCaller: longest?.caller ?? null, callers: rows,
    };
  }

  #row(period: Period, { caller, from }: Asker): GitHubLooksCaller {
    const key = keyOf({ caller, from });
    let row = period.callers.get(key);
    if (!row) period.callers.set(key, row = { caller, from, wanted: 0, refused: 0, longestGapMs: 0 });
    return row;
  }
}
