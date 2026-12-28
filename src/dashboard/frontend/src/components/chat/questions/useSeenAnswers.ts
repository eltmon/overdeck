/**
 * Tells the server which new answers were on screen (PAN-7670): any part of one, for a second, while the
 * operator had the conversation in view (`conversationReadReports.ts`). Nothing here renders on a scroll.
 */
import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { compareTimelineKeys, type QuestionAnswer, type QuestionRow, type TimelineKey } from '@overdeck/contracts';
import { reportRead, useViewedConversations } from '../../../lib/conversationReadReports';
import type { VisibleRangeStore } from '../messageBars/visibleRange';

const SEEN_AFTER_MS = 1000;

/** The new answers, each once: the parts of a message have the same one. */
export function newAnswersOf(rows: readonly QuestionRow[]): QuestionAnswer[] {
  const answers = new Map<string, QuestionAnswer>();
  for (const { answer, isNew, later } of rows) {
    if (isNew && answer) answers.set(answer.messageId, answer);
    if (later?.isNew) answers.set(later.messageId, later);
  }
  return [...answers.values()];
}

export function useSeenAnswers({ conversationName, rows, isReady, visibleRange, markSeen }: {
  conversationName: string;
  rows: readonly QuestionRow[];
  /** While the rows are read again nothing is reported: the line after an absence first says what was new. */
  isReady: boolean;
  visibleRange: VisibleRangeStore;
  markSeen: (answerIds: readonly string[]) => void;
}): void {
  const queryClient = useQueryClient();
  const isViewed = useViewedConversations((state) => Boolean(state.viewed[conversationName]));
  /** Since when each new answer is on screen (epoch ms). It outlives a new read of the rows. */
  const sinceRef = useRef(new Map<string, number>());
  const sendingRef = useRef(new Set<string>());

  useEffect(() => {
    if (!isReady) return;
    const since = sinceRef.current;
    const sending = sendingRef.current;
    const answers = isViewed ? newAnswersOf(rows) : [];
    if (answers.length === 0) {
      since.clear();
      return;
    }
    const keys = answers.map(({ messageId, at, position }): TimelineKey => [at, position, 0, messageId]);
    let timer: ReturnType<typeof setTimeout> | undefined;

    const send = async (ids: string[]) => {
      for (const id of ids) sending.add(id);
      const isTaken = await reportRead(queryClient, conversationName, 'seen', ids);
      for (const id of ids) {
        sending.delete(id);
        // After a failure the next scroll starts the second again.
        since.delete(id);
      }
      if (isTaken) markSeen(ids);
    };
    const check = () => {
      clearTimeout(timer);
      const range = visibleRange.get();
      const now = Date.now();
      const due: string[] = [];
      let next = Infinity;
      for (const key of keys) {
        const id = key[3];
        if (!range || compareTimelineKeys(key, range.first) < 0 || compareTimelineKeys(range.last, key) < 0) {
          since.delete(id);
          continue;
        }
        if (sending.has(id)) continue;
        const from = since.get(id) ?? now;
        since.set(id, from);
        if (now - from >= SEEN_AFTER_MS) due.push(id);
        else next = Math.min(next, from + SEEN_AFTER_MS);
      }
      if (due.length > 0) void send(due);
      if (next < Infinity) timer = setTimeout(check, next - now);
    };
    check();
    const unsubscribe = visibleRange.subscribe(check);
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [conversationName, isReady, isViewed, markSeen, queryClient, rows, visibleRange]);
}
