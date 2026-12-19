/**
 * The timeline model: a sorted event list and the alive set it implies at the
 * current history time.
 *
 * - `applyUntil(t)` moves forward incrementally and reports what changed.
 * - `seek(t)` resets and replays from the first event, so the alive set at a
 *   given t never depends on where the cursor was before (D3).
 * - Inconsistent but sorted host data never throws (D23): an A on an alive
 *   path acts as M, an M on a missing path acts as A, and a D on a missing
 *   path is ignored.
 *
 * Time is always an argument; this module reads no clock (D4).
 */

import type { Milestone, TimelapseEvent } from './schema.js';

export interface FileState {
  /** When the file (last) came into existence. */
  addedT: number;
  /** When the file was last added or modified. */
  lastTouchedT: number;
  lastCommit?: string;
  lastAuthor?: string;
}

/** Net changes from one apply: each path appears in at most one list. */
export interface TimelineChanges {
  added: string[];
  removed: string[];
  touched: string[];
}

function stableSortByT(events: readonly TimelapseEvent[]): TimelapseEvent[] {
  return events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => a.event.t - b.event.t || a.index - b.index)
    .map(({ event }) => event);
}

/** The milestones with `prevT < m.t <= t`, in milestone order. */
export function milestonesCrossed(prevT: number, t: number, milestones: readonly Milestone[]): Milestone[] {
  return milestones.filter((m) => prevT < m.t && m.t <= t);
}

export class Timeline {
  private list: TimelapseEvent[];
  private readonly aliveMap = new Map<string, FileState>();
  private next = 0;
  private time: number;

  /** `events` must be sorted ascending by t (validateTimelapseData checks it). */
  constructor(events: readonly TimelapseEvent[]) {
    this.list = [...events];
    // Nothing is applied yet; the first applyUntil or seek sets the time.
    this.time = Number.NEGATIVE_INFINITY;
  }

  get events(): readonly TimelapseEvent[] {
    return this.list;
  }

  get alive(): ReadonlyMap<string, FileState> {
    return this.aliveMap;
  }

  /** Index of the next event to apply. */
  get cursor(): number {
    return this.next;
  }

  /** The history time the alive set reflects; -Infinity before the first applyUntil or seek. */
  get t(): number {
    return this.time;
  }

  get firstT(): number {
    return this.list.length > 0 ? this.list[0].t : 0;
  }

  get endT(): number {
    return this.list.length > 0 ? this.list[this.list.length - 1].t : 0;
  }

  /** The t of the next unapplied event, or Infinity at the end. */
  get nextEventT(): number {
    return this.next < this.list.length ? this.list[this.next].t : Number.POSITIVE_INFINITY;
  }

  /** Applies every event with `event.t <= t` that is not yet applied. */
  applyUntil(t: number): TimelineChanges {
    const wasAlive = new Map<string, boolean>();
    while (this.next < this.list.length && this.list[this.next].t <= t) {
      const event = this.list[this.next];
      if (!wasAlive.has(event.path)) wasAlive.set(event.path, this.aliveMap.has(event.path));
      this.applyEvent(event);
      this.next += 1;
    }
    if (t > this.time) this.time = t;
    const changes: TimelineChanges = { added: [], removed: [], touched: [] };
    for (const [path, was] of wasAlive) {
      const is = this.aliveMap.has(path);
      if (!was && is) changes.added.push(path);
      else if (was && !is) changes.removed.push(path);
      else if (was && is) changes.touched.push(path);
    }
    return changes;
  }

  /** Clears the alive set and replays from the first event up to t. */
  seek(t: number): void {
    this.aliveMap.clear();
    this.next = 0;
    this.time = t;
    while (this.next < this.list.length && this.list[this.next].t <= t) {
      this.applyEvent(this.list[this.next]);
      this.next += 1;
    }
  }

  /**
   * Adds events. Events after the current end and after the applied time
   * are appended in place; anything else is merged into sorted position
   * (ties keep existing events first) and the alive set is rebuilt at the
   * current t; `rebuilt: true` tells the caller to rebuild its layout too.
   */
  append(events: readonly TimelapseEvent[]): { rebuilt: boolean } {
    if (events.length === 0) return { rebuilt: false };
    const incoming = stableSortByT(events);
    // Fast path only for events after both the end and the applied time: an event at the
    // time the alive set already reflects would otherwise stay unapplied while paused.
    if (this.list.length === 0 || (incoming[0].t >= this.endT && incoming[0].t > this.time)) {
      for (const event of incoming) this.list.push(event);
      return { rebuilt: false };
    }
    const merged: TimelapseEvent[] = [];
    let i = 0;
    let j = 0;
    while (i < this.list.length || j < incoming.length) {
      if (j >= incoming.length || (i < this.list.length && this.list[i].t <= incoming[j].t)) merged.push(this.list[i++]);
      else merged.push(incoming[j++]);
    }
    this.list = merged;
    this.seek(this.time);
    return { rebuilt: true };
  }

  private applyEvent(event: TimelapseEvent): void {
    const existing = this.aliveMap.get(event.path);
    if (event.action === 'D') {
      // A D on a missing path is ignored.
      if (existing) this.aliveMap.delete(event.path);
      return;
    }
    // An A on an alive path acts as M; an M on a missing path acts as A.
    const state: FileState = existing ?? { addedT: event.t, lastTouchedT: event.t };
    state.lastTouchedT = event.t;
    if (event.commit !== undefined) state.lastCommit = event.commit;
    else delete state.lastCommit;
    if (event.author !== undefined) state.lastAuthor = event.author;
    else delete state.lastAuthor;
    if (!existing) this.aliveMap.set(event.path, state);
  }
}
