/**
 * What the writer of a message may read about it afterwards (PAN-7885): a guest of a shared session in the shared view, a
 * teammate on `/team`. One state and one sentence, from the texts that the gate posts in a service. Never that, or how,
 * the owner edited the text.
 *
 * A status can be shown again long after it was made, so a countdown names the time that is left, never more than that
 * (PAN-8439). An approved prompt whose delivery failed has its sentence in `reason`, and reads as `ended`.
 */
import { countdownWords } from '@overdeck/contracts';

import type { ForeignMessageRecord } from '../../../lib/overdeck/foreign-message-records.js';
import { COUNTDOWN_TEXT } from './approval-countdown.js';
import { WRITER_TEXT } from './approval-gate.js';

export interface WriterStatus {
  readonly state: 'waits' | 'approved' | 'ended';
  readonly text: string;
}

/** At least 1: a deadline that has just passed waits for the pass that decides. From 2 minutes on, whole minutes. */
function secondsLeft(autoAtMs: number, nowMs: number): number {
  const seconds = Math.max(1, Math.ceil((autoAtMs - nowMs) / 1_000));
  return seconds < 120 ? seconds : seconds - (seconds % 60);
}

export function writerStatusOf(record: ForeignMessageRecord, nowMs = Date.now()): WriterStatus {
  const { status, reason, autoAtMs, autoSeconds, claimedAtMs, lastError } = record;
  const owner = record.context.ownerName ?? 'the owner';
  switch (status) {
    case 'waiting':
      if (autoAtMs !== null && autoSeconds !== null) return { state: 'waits', text: COUNTDOWN_TEXT.goesOn(owner, countdownWords(secondsLeft(autoAtMs, nowMs))) };
      // After a try that failed it may have arrived, so nothing here says that no model has read it.
      return { state: 'waits', text: lastError === null ? WRITER_TEXT.waits(owner) : COUNTDOWN_TEXT.waitsNow(owner) };
    case 'sending':
    case 'sent':
      if (reason !== null) return { state: 'ended', text: reason };
      // A press clears the seconds of a countdown.
      return { state: 'approved', text: autoSeconds === null ? WRITER_TEXT.approved(owner) : COUNTDOWN_TEXT.wentOn };
    case 'declined':
      // Only a try claims an entry. One of a countdown ended it here, so the owner decided nothing.
      return { state: 'ended', text: claimedAtMs !== null && autoSeconds !== null ? WRITER_TEXT.mayNotWrite(owner) : WRITER_TEXT.declined(owner, reason) };
    case 'expired':
      return { state: 'ended', text: WRITER_TEXT.expired(owner) };
    case 'withdrawn':
    case 'disconnected':
      return { state: 'ended', text: 'Your message was deleted before anybody decided about it.' };
  }
}
