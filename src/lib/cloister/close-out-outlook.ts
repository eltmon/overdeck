/**
 * PAN-7452: what the automatic close-out knows about one merged issue that waits:
 * its change is not live yet, the delay runs, or something holds it.
 *
 * The patrol runs in the deacon and notes an outlook there. The deacon sends each
 * change to the dashboard, which notes it too and derives the issue again
 * (`dashboard/server/services/close-out-state.ts`). In memory only: after a start
 * an issue has no outlook until the first pass, and that says nothing about it.
 *
 * A leaf: both processes load it, so it imports only types.
 */
import type { CloseOutHold } from '../lifecycle/close-out-holds.js';

export type CloseOutOutlook =
  | { status: 'not-live'; details: string }
  /** `since`: ISO time the delay counts from. The reader adds the delay, so a changed delay shows at once. */
  | { status: 'scheduled'; since: string }
  /**
   * `needsYou`: nothing but a person will move the issue. `unfinished`: work of the issue is still open, and not only
   * the close-out waits (a paused agent, a missed check). Then its merge releases no other issue (PAN-8314).
   */
  | { status: 'held'; reason: string; details: string; needsYou: boolean; unfinished?: true };

type OutlookListener = (issueId: string, outlook: CloseOutOutlook | null) => void;

const outlooks = new Map<string, CloseOutOutlook>();
const listeners = new Set<OutlookListener>();

/** Null: not known (any more). The listeners hear only of a change. */
export function noteCloseOutOutlook(issueId: string, outlook: CloseOutOutlook | null): void {
  const id = issueId.toUpperCase();
  if (JSON.stringify(outlooks.get(id) ?? null) === JSON.stringify(outlook)) return;
  if (outlook) outlooks.set(id, outlook); else outlooks.delete(id);
  for (const listener of listeners) {
    try {
      listener(id, outlook);
    } catch (error) {
      console.warn(`[close-out-outlook] ${id}: listener failed:`, error);
    }
  }
}

export function closeOutOutlook(issueId: string): CloseOutOutlook | null {
  return outlooks.get(issueId.toUpperCase()) ?? null;
}

export function onCloseOutOutlookChanged(listener: OutlookListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** An outlook that came from the other process. Undefined: not a valid one. */
export function parseCloseOutOutlook(value: unknown): CloseOutOutlook | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object') return undefined;
  const { status, details, since, reason, needsYou, unfinished } = value as Record<string, unknown>;
  if (status === 'not-live' && typeof details === 'string') return { status, details };
  if (status === 'scheduled' && typeof since === 'string' && Number.isFinite(Date.parse(since))) return { status, since };
  if (status === 'held' && typeof reason === 'string' && typeof details === 'string' && typeof needsYou === 'boolean') {
    return { status, reason, details, needsYou, ...(unfinished === true ? { unfinished } : {}) };
  }
  return undefined;
}

/** What has to happen before an unfinished issue closes. */
export function howAHeldIssueCloses(issueId: string): string {
  return `The issue closes by itself after a pull request that says "Closes #${issueId.replace(/^.*-/, '')}" merges and nothing else of it is open. If it is finished already, run \`pan close ${issueId}\`.`;
}

/** The short reasons, the one that explains most first. */
const HOLD_REASONS: ReadonlyArray<[CloseOutHold['kind'], string]> = [
  ['open-pr', 'a pull request of it is still open'],
  ['reopened', 'it was reopened after its merge'],
  ['partial', 'no merged pull request finishes it'],
  ['open-branch', 'a branch still has unmerged commits'],
];

/** The outlook of an issue with these holds, or null when they are only failed reads, which say nothing. */
export function heldOutlook(issueId: string, holds: readonly CloseOutHold[]): CloseOutOutlook | null {
  const has = (kind: CloseOutHold['kind']) => holds.some((hold) => hold.kind === kind);
  const reason = HOLD_REASONS.find(([kind]) => has(kind))?.[1];
  if (!reason) return null;
  const texts = holds.filter((hold) => hold.kind !== 'unreadable').map((hold) => hold.text).join('; ');
  return {
    status: 'held',
    reason,
    // The issue page shows it as a sentence.
    details: `${texts.charAt(0).toUpperCase()}${texts.slice(1)}. ${howAHeldIssueCloses(issueId)}`,
    // With an open pull request, or after a reopen, the work goes on. A read that failed may hide either.
    needsYou: !has('open-pr') && !has('reopened') && !has('unreadable'),
    unfinished: true,
  };
}
