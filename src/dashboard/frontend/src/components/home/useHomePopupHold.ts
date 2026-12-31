/**
 * PAN-8037 — the windows of questions, plans and permissions stay closed over Home for everything that Home answers in
 * its rows. A drawn card holds its own windows, but a new question can be known before it has a card: while the page
 * holds its rows (PAN-8285), or until the server's list has it. So Home holds the windows for its whole list, for what
 * the page knows and the list does not say yet, and all of them while it reads the list.
 */
import { useEffect, useLayoutEffect, useRef } from 'react';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { useHoldAllPopups, useHoldPopups, useLoopPopupHold } from '../../lib/loop/loopPopupHold';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import type { PendingInputSubject } from '../../lib/store';
import { answeredSubjectIds, queueItemKind } from '../needsYou/DecisionAnswer';

/** When the list does not have a question after this time, its window opens, or nothing would show it. */
export const LIST_LAG_MS = 5_000;

/** A new question of the same agent has another key. */
const keyOf = ({ agentId, permissionRequestIds, pendingAskUserQuestion, pendingProposedPlan }: PendingInputSubject): string =>
  JSON.stringify([agentId, permissionRequestIds, pendingAskUserQuestion?.toolUseId, pendingProposedPlan?.toolUseId]);

function useHoldUntilListed(known: readonly PendingInputSubject[]): void {
  const holds = useRef(new Map<string, () => void>());
  const keys = known.filter((subject) => queueItemKind({ subject }) !== 'open').map(keyOf).join('\n');
  useLayoutEffect(() => {
    const now = new Set(keys ? keys.split('\n') : []);
    for (const [key, end] of holds.current) {
      if (now.has(key)) continue;
      end();
      holds.current.delete(key);
    }
    for (const key of now) {
      if (holds.current.has(key)) continue;
      const release = useLoopPopupHold.getState().hold([(JSON.parse(key) as [string])[0]]);
      const timer = setTimeout(release, LIST_LAG_MS);
      holds.current.set(key, () => { clearTimeout(timer); release(); });
    }
  }, [keys]);
  useLayoutEffect(() => {
    const all = holds.current;
    return () => {
      all.forEach((end) => end());
      all.clear();
    };
  }, []);
}

interface HomePopupHold {
  /** The rows of "Needs you", drawn or not. */
  items: readonly NeedsYouItem[];
  /** What the page itself knows and Home will show. */
  known: readonly PendingInputSubject[];
  /** Home does not know yet what needs the person. */
  reading: boolean;
  /** The person asks for one that has no card, for example with a click on its notification. */
  onAsked: () => void;
}

export function useHomePopupHold({ items, known, reading, onAsked }: HomePopupHold): void {
  useHoldPopups(items.flatMap(answeredSubjectIds));
  useHoldUntilListed(known);
  useHoldAllPopups(reading);
  useEffect(() => useAskUserQuestionUiStore.subscribe((now, before) => {
    if (now.reopenNonce === before.reopenNonce || !now.reopenId) return;
    // The card that is drawn takes the request itself, and no row has to move.
    if (!document.querySelector(`[data-subject-id="${CSS.escape(now.reopenId)}"]`)) onAsked();
  }), [onAsked]);
}
