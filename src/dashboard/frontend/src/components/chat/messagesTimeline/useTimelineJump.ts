/**
 * One jump path for bookmarks and message bars (PAN-7204): find the row of a
 * request, load older rows when it is not there, then land on it.
 */
import { useEffect, useRef } from 'react';
import type { TimelineKey } from '@overdeck/contracts';
import type { MessagesTimelineRow } from '../MessagesTimeline.logic';
import type { JumpTarget } from '../useOlderHistory';

export interface TimelineJumpRequest {
  messageId: string;
  /** A new number for each jump, so that the same target can be asked for again. */
  nonce: number;
  key?: TimelineKey;
  kind?: 'typed' | 'agent' | 'handoff' | 'compaction' | 'bookmark' | 'question';
  /** The message may have no row of its own, such as a tool call: then the row at the place of `key` will do (PAN-7670). */
  isPlace?: boolean;
}

export type TimelineJumpState = 'loading' | 'found' | 'missing';

/** The row to land on, or -1. A compaction without its divider lands on the first row that is not older. */
function rowIndexOf(rows: readonly MessagesTimelineRow[], { messageId, key, kind, isPlace }: TimelineJumpRequest, hasOlder: boolean): number {
  if (kind !== 'compaction') {
    const own = rows.findIndex((row) => row.kind === 'message' && row.message.id === messageId);
    if (own >= 0 || !isPlace || !key) return own;
    // The working indicator has the time of the newest entry, and is no place.
    return rows.findLastIndex((row) => row.kind !== 'working' && row.createdAt && row.createdAt <= key[0]);
  }
  const divider = rows.findIndex((row) => row.kind === 'compact-boundary' && row.boundary.id === messageId);
  if (divider >= 0 || !key) return divider;
  const oldest = rows.find((row) => row.createdAt)?.createdAt;
  if (!oldest || (hasOlder && oldest > key[0])) return -1;
  return rows.findIndex((row) => row.createdAt && row.createdAt >= key[0]);
}

export function useTimelineJump({ request, rows, hasOlder, loadOlderUntil, land, settle }: {
  request: TimelineJumpRequest | null;
  rows: readonly MessagesTimelineRow[];
  hasOlder: boolean;
  loadOlderUntil?: ((target: string | JumpTarget) => Promise<boolean>) | undefined;
  land: (index: number, rowId: string) => void;
  settle: (nonce: number, state: TimelineJumpState) => void;
}): void {
  /** The newest request; an older one that is still loading no longer moves the timeline. */
  const newestRef = useRef<number | null>(null);
  const settledRef = useRef<number | null>(null);
  const loadingRef = useRef<number | null>(null);

  useEffect(() => {
    if (!request) return;
    const { nonce, messageId, key, kind, isPlace } = request;
    newestRef.current = nonce;
    if (settledRef.current === nonce) return;
    const finish = (state: 'found' | 'missing') => {
      settledRef.current = nonce;
      settle(nonce, state);
    };

    const index = rowIndexOf(rows, request, hasOlder);
    if (index >= 0) {
      land(index, rows[index]!.id);
      finish('found');
      return;
    }
    if (!hasOlder || !loadOlderUntil) {
      finish('missing');
      return;
    }
    // This effect runs again with the loaded rows and then lands.
    if (loadingRef.current === nonce) return;
    loadingRef.current = nonce;
    settle(nonce, 'loading');
    void loadOlderUntil(key ? { messageId, key, isPlace: kind === 'compaction' || isPlace === true } : messageId).then((found) => {
      if (!found && newestRef.current === nonce && settledRef.current !== nonce) finish('missing');
    });
  }, [request, rows, hasOlder, loadOlderUntil, land, settle]);
}
