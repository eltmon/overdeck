/**
 * watched-reads (PAN-7177) — a set of named answers that the server checks once
 * for all pages, with one event when any of them changes. The event names what
 * changed, unless an answer came or went: then a page must read the whole set to
 * learn which feeds it has to poll itself (PAN-7355).
 *
 * `needs-you-state.ts` and `page-status.ts` each hold one set. While at least one
 * page watches (`retain`), every source is read again after its own `everyMs`.
 * When an answer differs, the revision goes up and `emit` runs. The page then
 * reads the set's route with that revision and gets what the check already
 * computed. A read without a revision, with one from before this server run, or while no page watches,
 * reads the sources again, except one that was read within its own `everyMs`.
 *
 * Sources are independent. One that fails or hangs never delays another source's
 * event; a read waits `READ_WAIT_MS` for it at most. A source whose last read
 * failed, or that has not answered yet, is left out of `feeds` and named in
 * `unanswered`, so that a page polls that feed's own route until it is back.
 *
 * The first look at an answer is not a change by itself (PAN-7515). For a large one it
 * compares with what a route has already `served`, and a first answer is announced only
 * when a reader was told that it is missing.
 */
import { settleWithin } from '../../../lib/time-limit.js';

export interface WatchedSource {
  /** The body of the feed's own route. */
  read: () => unknown;
  /** The least time between two reads. Absent: every check and every read without a revision. */
  everyMs?: number;
  /** What counts as a change, for an answer with parts that always move. Absent: the whole answer. */
  changeKey?: (data: never) => unknown;
  /** Read it again this many ms after an answer, while a page watches: for one that is moving just now. Null: at its own pace. */
  againMs?: (data: never) => number | null;
  /** The answer is large: leave it out of `feeds`, and give only the time since it changed, in `ages`. */
  large?: boolean;
}

export interface WatchedAnswers<Name extends string> {
  revision: number;
  feeds: Partial<Record<Name, unknown>>;
  /** Milliseconds since each answer was read; for a `large` one, since its last change. A page keeps what it read later. */
  ages: Partial<Record<Name, number>>;
  /** Feeds without a current answer: the last read failed, or none has finished yet. */
  unanswered: Name[];
}

export const CHECK_INTERVAL_MS = 5_000;
export const WAKE_DELAY_MS = 500;
export const READ_WAIT_MS = 3_000;
export const SOURCE_LIMIT_MS = 20_000;
/** After `touch`, the least time between two reads of a source. */
export const TOUCHED_EVERY_MS = 10_000;
/** Changes that land together go out as one event. */
export const EMIT_DELAY_MS = 50;

interface Slot {
  /** Absent before the first answer, and after a failed read. */
  answer?: { data: unknown; key: string; readAt: number; changedAt: number };
  /** When the last read began. */
  readAt?: number;
  /** Something it shows changed since that read began. */
  touched?: boolean;
  /** Before the first look: the key of what a route answered with, and when it began to read that. */
  served?: { key: string; readAt: number };
  /** A reader was told that there is no answer, so the next one is news. */
  missed?: boolean;
  running?: Promise<void>;
  /** The read that starts when `running` ends: its callers asked after `running` began. */
  next?: Promise<void>;
  /** The read that `againMs` asked for. */
  againTimer?: ReturnType<typeof setTimeout>;
}

export function createWatchedReads<Name extends string>(
  label: string,
  sources: Record<Name, WatchedSource>,
  /** `changed` is absent when a page must read the whole set: an answer came or went, or what is sent `alongside` changed. */
  emit: (revision: number, changed?: readonly Name[]) => void,
  /** Sent beside the answers by the caller. It is compared at every check, so it must be cheap; `{}` when there is nothing. */
  alongside: () => object = () => ({}),
) {
  const names = Object.keys(sources) as Name[];
  const slots = Object.fromEntries(names.map((name) => [name, {}])) as Record<Name, Slot>;
  // Revisions of one server run start at its start time, so a page that outlives a restart never
  // meets the number it already holds. A number from before this run says nothing about it.
  const startRevision = Date.now();
  let revision = startRevision;
  let emitTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let checkTimer: ReturnType<typeof setInterval> | null = null;
  let watchers = 0;
  const woken = new Set<Name>();
  let alongsideKey = '{}';

  /** What changed since the last event. */
  const changedNames = new Set<Name>();
  let changedUnnamed = false;

  const changed = (name?: Name): void => {
    revision += 1;
    if (name === undefined) changedUnnamed = true;
    else changedNames.add(name);
    emitTimer ??= setTimeout(() => {
      emitTimer = null;
      const named = changedUnnamed ? undefined : [...changedNames];
      changedNames.clear();
      changedUnnamed = false;
      emit(revision, named);
    }, EMIT_DELAY_MS);
  };

  const keyOf = (name: Name, data: unknown): string => {
    const { changeKey } = sources[name];
    return JSON.stringify(changeKey ? changeKey(data as never) : data) ?? '';
  };

  const load = async (name: Name): Promise<void> => {
    const readAt = Date.now();
    try {
      const data = await settleWithin(
        (async () => sources[name].read())(),
        SOURCE_LIMIT_MS,
        () => new Error(`no answer within ${SOURCE_LIMIT_MS / 1000} s`),
      );
      const { large, againMs } = sources[name];
      const key = keyOf(name, data);
      const slot = slots[name];
      const { answer: before, served, missed } = slot;
      const known = before ?? (served && { key: served.key, changedAt: served.readAt });
      slot.answer = { data: large ? undefined : data, key, readAt, changedAt: known?.key === key ? known.changedAt : Date.now() };
      slot.served = undefined;
      slot.missed = false;
      if (before ? before.key !== key : missed) changed(before && name);
      const again = watchers > 0 ? againMs?.(data as never) ?? null : null;
      if (again !== null) slots[name].againTimer = setTimeout(() => { void refresh(name); }, again);
    } catch (error) {
      console.warn(`[${label}] ${name} could not be read; pages poll it themselves:`, error instanceof Error ? error.message : error);
      if (!slots[name].answer) return;
      slots[name].answer = undefined;
      // The event below tells the pages.
      slots[name].missed = true;
      changed();
    }
  };

  /** Read one source. The answer is never older than this call. */
  const refresh = (name: Name): Promise<void> => {
    const slot = slots[name];
    if (slot.running) {
      slot.next ??= slot.running.then(() => { slot.next = undefined; return refresh(name); });
      return slot.next;
    }
    clearTimeout(slot.againTimer);
    slot.readAt = Date.now();
    slot.touched = false;
    const running = load(name).then(() => { if (slot.running === running) slot.running = undefined; });
    slot.running = running;
    return running;
  };

  /** Its own `everyMs` has passed since the last read. A check comes a little early or late, so half of one counts. */
  const isDue = (name: Name): boolean => {
    const { readAt = 0, touched } = slots[name];
    const everyMs = sources[name].everyMs ?? 0;
    return Date.now() - readAt >= (touched ? Math.min(everyMs, TOUCHED_EVERY_MS) : everyMs) - CHECK_INTERVAL_MS / 2;
  };

  /** The periodic check: a source still being read is left alone. */
  const check = (): void => {
    const key = JSON.stringify(alongside());
    if (key !== alongsideKey) changed();
    alongsideKey = key;
    for (const name of names) if (!slots[name].running && isDue(name)) void refresh(name);
  };

  const snapshot = (only: readonly Name[]): WatchedAnswers<Name> => {
    const unanswered = only.filter((name) => !slots[name].answer);
    for (const name of unanswered) slots[name].missed = true;
    return {
      revision,
      feeds: Object.fromEntries(only.flatMap((name) => {
        const answer = slots[name].answer;
        return answer && !sources[name].large ? [[name, answer.data]] : [];
      })) as Partial<Record<Name, unknown>>,
      ages: Object.fromEntries(only.flatMap((name) => {
        const answer = slots[name].answer;
        return answer ? [[name, Date.now() - (sources[name].large ? answer.changedAt : answer.readAt)]] : [];
      })) as Partial<Record<Name, number>>,
      unanswered,
    };
  };

  return {
    /**
     * Every feed's answer: the checked ones when they are at least as new as `wanted`, else read again now.
     * `restMs` is for a reader that asks regularly without a page: an answer younger than that is good enough,
     * and a source that failed rests as long. `only` names the feeds to read and to return (PAN-7440).
     */
    async read(wanted?: number, restMs?: (name: Name) => number, only: readonly Name[] = names): Promise<WatchedAnswers<Name>> {
      // Without a watcher nothing was checked lately, whatever the number.
      if (watchers > 0 && wanted !== undefined && wanted > startRevision && revision >= wanted) return snapshot(only);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, READ_WAIT_MS); });
      await Promise.race([Promise.all(only.filter((name) => (restMs
        ? Date.now() - (slots[name].readAt ?? 0) >= restMs(name)
        : isDue(name) || !slots[name].answer)).map(refresh)), limit]);
      clearTimeout(timer);
      return snapshot(only);
    },
    /** Check regularly until the returned release is called. */
    retain(): () => void {
      watchers += 1;
      checkTimer ??= setInterval(check, CHECK_INTERVAL_MS);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        watchers -= 1;
        if (watchers > 0 || !checkTimer) return;
        clearInterval(checkTimer);
        checkTimer = null;
        for (const name of names) clearTimeout(slots[name].againTimer);
      };
    },
    /**
     * A route has just answered with this, and began to read it at `readAt`. Only until the first look (PAN-7515).
     * It must be the whole answer: a filtered one would hide a change from every other page.
     */
    served(name: Name, data: () => unknown, readAt: number): void {
      const slot = slots[name];
      if (slot.answer) return;
      try {
        const key = keyOf(name, data());
        if (slot.served?.key !== key) slot.served = { key, readAt };
      } catch {
        // Without it the first look counts as a change, and a page reads the route once more.
      }
    },
    /** Something that this feed shows changed: read it at the next check, but at most every `TOUCHED_EVERY_MS`. */
    touch(name: Name): void {
      slots[name].touched = true;
    },
    /** Something that the caller sends beside the answers changed. */
    bump: (): void => changed(),
    /** The number of the last change. */
    revision: (): number => revision,
    /** This feed may have changed: check it soon, when a page is watching. The regular check finds a change without it. */
    wake(name: Name): void {
      if (watchers === 0) return;
      woken.add(name);
      wakeTimer ??= setTimeout(() => {
        wakeTimer = null;
        const due = [...woken];
        woken.clear();
        for (const each of due) void refresh(each);
      }, WAKE_DELAY_MS);
    },
  };
}
