/**
 * Keeps the delegation log still while somebody may be about to click in it (PAN-8211), as the rows of the
 * issue list keep their place (PAN-8276). While the mouse moves over the log, or the keyboard is on a button in
 * it, new delegations do not come in above the rows and the numbers do not change. A row that is shown still
 * changes in its place. Everything new shows in one step when nobody is there, or on request.
 *
 * PAN-8285 brings a shared hold for lists with groups (`useListHold`). It ends when a page has read
 * everything; this one is for what comes after that.
 */
import { useEffect, useRef, useState, type FocusEvent, type PointerEvent } from 'react';
import type { DelegationLogPage, DelegationLogRecord, DelegationLogSummary } from '@overdeck/contracts';

/** A mouse that rests for longer is not about to click. */
const MOUSE_REST_MS = 60_000;
const CHECK_MS = 1_000;

type Pages = { readonly pages: readonly DelegationLogPage[] } | undefined;
/** `ready`: rows and numbers were read, or the numbers failed. Only then is there something to keep still. */
interface Drawn { name: string; rows: Pages; summary: DelegationLogSummary | undefined; ready: boolean }

const recordsOf = (rows: Pages): DelegationLogRecord[] => rows?.pages.flatMap(({ records }) => records) ?? [];

/** The rows that were drawn, as they are now, and below them what is older. `changes`: how many wait above. */
export function stillRows(drawn: readonly DelegationLogRecord[], now: readonly DelegationLogRecord[]): { records: DelegationLogRecord[]; changes: number } {
  const newest = new Map(now.map((record) => [record.id, record]));
  const known = new Set(drawn.map(({ id }) => id));
  const last = now.findLastIndex(({ id }) => known.has(id));
  return {
    records: [...drawn.map((record) => newest.get(record.id) ?? record), ...(drawn.length > 0 && last === -1 ? [] : now.slice(last + 1))],
    changes: now.slice(0, last === -1 && drawn.length > 0 ? now.length : last).filter(({ id }) => !known.has(id)).length,
  };
}

/** Another `name` is another log, and starts anew. */
export function useStillLog(name: string, rows: Pages, summary: DelegationLogSummary | undefined, ready: boolean) {
  const [inUse, setInUse] = useState(false);
  const [drawn, setDrawn] = useState<Drawn>({ name, rows, summary, ready });
  // Only what is on the screen can move. A log that waits for its numbers is not there yet, also when another filter was just chosen.
  const still = inUse && drawn.name === name && drawn.ready;
  if (!still && (drawn.name !== name || drawn.rows !== rows || drawn.summary !== summary || drawn.ready !== ready)) setDrawn({ name, rows, summary, ready });

  const area = useRef<HTMLDivElement>(null);
  /** When the mouse last moved over the log; null while it is not there. */
  const mouseAt = useRef<number | null>(null);
  const check = () => {
    const mouse = mouseAt.current !== null && Date.now() - mouseAt.current < MOUSE_REST_MS;
    setInUse(document.visibilityState !== 'hidden' && (mouse || !!area.current?.querySelector(':focus-visible')));
  };
  useEffect(() => {
    if (!inUse) return;
    // For what has no event: a mouse at rest, a hidden page, and a focused button that went away.
    const checks = setInterval(check, CHECK_MS);
    return () => clearInterval(checks);
  }, [inUse]);

  // A finger does not rest on a row, so only a mouse counts.
  const onMouse = ({ pointerType }: PointerEvent) => {
    if (pointerType !== 'mouse') return;
    mouseAt.current = Date.now();
    if (!inUse) setInUse(true);
  };
  const { records, changes } = still ? stillRows(recordsOf(drawn.rows), recordsOf(rows)) : { records: recordsOf(rows), changes: 0 };
  return {
    /** What is drawn does not move now. */
    still,
    records,
    changes,
    summary: still ? drawn.summary : summary,
    /** The person asks for everything now: the next drawing takes what is known then, not what was known at the press. */
    release: () => setDrawn((last) => ({ ...last, ready: false })),
    areaProps: {
      ref: area,
      onPointerEnter: onMouse,
      onPointerMove: onMouse,
      onPointerLeave: () => { mouseAt.current = null; check(); },
      onFocus: ({ target }: FocusEvent) => { if (target.matches(':focus-visible')) setInUse(true); },
    },
  };
}
