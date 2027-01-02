/**
 * PAN-8450: a held message goes out without moving (`lib/heldMessages.ts` draws it as a row).
 *
 * Sending it adds the "Working…" row and changes what is around it, and a timeline that is pinned to the end
 * would scroll and move the bubble. So from the moment the server is back until the transcript has something
 * new, the pinned timeline keeps the row where it was on screen while it waited.
 */
import { useLayoutEffect, useState, type RefObject } from 'react';
import type { ChatMessage, FailedMessage, WorkLogEntry } from '../chat-types';
import { useConnectionPhase } from '../../../lib/connectionState';
import { heldToChatMessages } from '../../../lib/heldMessages';
import { escapeDataAttributeValue } from './helpers';

/** Changes when the transcript has something new; the local rows of sent messages do not count. */
function transcriptSignature(messages: readonly ChatMessage[], workLog: readonly WorkLogEntry[]): string {
  const said = messages.filter((message) => !message.id.startsWith('optimistic-'));
  const last = said.at(-1);
  return `${said.length}:${last?.id ?? ''}:${last?.text.length ?? 0}:${workLog.length}`;
}

function createHeldHandover() {
  /** The rows that waited, in order; the first one is the one whose place is kept. */
  let waited: string[] = [];
  let transcript = '';
  let top: number | null = null;
  let holding = false;

  const rowTop = (root: HTMLElement) => (waited.length === 0 ? null : root
    .querySelector(`[data-message-id="${escapeDataAttributeValue(waited[0]!)}"]`)?.getBoundingClientRect().top ?? null);

  return {
    /** True while the timeline must not scroll to its end. */
    isHolding: () => holding,
    sync(live: boolean, heldIds: string[], messages: readonly ChatMessage[], workLog: readonly WorkLogEntry[]) {
      // A commit comes with every frame of a scroll, so the messages are read only when a row waited.
      if (waited.length === 0 && (live || heldIds.length === 0)) {
        holding = false;
        return;
      }
      const now = transcriptSignature(messages, workLog);
      if (!live) {
        waited = heldIds;
        transcript = now;
        holding = false;
        return;
      }
      holding = now === transcript && waited.some((id) => heldIds.includes(id) || messages.some((message) => message.id === id));
      if (!holding) waited = [];
    },
    /** While holding, put the row back where it was; else remember where it is. */
    settle(root: HTMLElement | null, pinned: boolean) {
      if (!root) return;
      const current = rowTop(root);
      if (current === null) return;
      if (holding && pinned && top !== null) root.scrollTop += current - top;
      else top = current;
    },
  };
}

export function useHeldHandover(
  scrollRef: RefObject<HTMLDivElement | null>,
  pinnedRef: RefObject<boolean>,
  failed: readonly FailedMessage[] | undefined,
  messages: readonly ChatMessage[],
  workLog: readonly WorkLogEntry[],
) {
  const live = useConnectionPhase() === 'live';
  const [handover] = useState(createHeldHandover);
  useLayoutEffect(() => {
    handover.sync(live, heldToChatMessages(failed ?? []).map((message) => message.id), messages, workLog);
    handover.settle(scrollRef.current, pinnedRef.current);
  });
  return handover;
}
