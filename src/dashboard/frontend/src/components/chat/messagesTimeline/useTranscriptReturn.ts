/** After Back from the settings: the same message at the same height as before the click (PAN-7826). */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { forgetTranscriptReturn, transcriptReturnFor } from '../../../lib/transcriptReturn';
import { escapeDataAttributeValue } from './helpers';
import { useTimelineJump } from './useTimelineJump';

/** Rows above the message are measured late and move it; give up on a timeline that never comes to rest. */
const MAX_FRAMES = 60;
const TAKE_OVER_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

type JumpThrough = Pick<Parameters<typeof useTimelineJump>[0], 'rows' | 'hasOlder' | 'loadOlderUntil'>;

export function useTranscriptReturn({ conversationName, scrollRef, scrollToRow, unpin, ...jumpThrough }: JumpThrough & {
  conversationName: string | undefined;
  scrollRef: RefObject<HTMLDivElement | null>;
  scrollToRow: (index: number, rowId: string) => void;
  /** Keep the timeline from following the newest message. */
  unpin: () => void;
}): void {
  const [visit, setVisit] = useState(() => ({ conversationName, request: transcriptReturnFor(conversationName) }));
  // The same timeline may show another conversation: a request is only for its own.
  if (visit.conversationName !== conversationName) setVisit({ conversationName, request: transcriptReturnFor(conversationName) });
  const { request } = visit;
  const stopRef = useRef<(() => void) | null>(null);

  useEffect(() => forgetTranscriptReturn(conversationName), [conversationName]);
  useEffect(() => () => stopRef.current?.(), []);

  const land = (index: number, rowId: string) => {
    const scroll = scrollRef.current;
    if (!scroll || !request) return;
    scrollToRow(index, rowId);
    let frame = 0;
    let frames = 0;
    let agreed = 0;
    const stop = () => {
      cancelAnimationFrame(frame);
      for (const event of TAKE_OVER_EVENTS) scroll.removeEventListener(event, stop);
    };
    const align = () => {
      const message = scroll.querySelector(`[data-message-id="${escapeDataAttributeValue(request.messageId)}"]`);
      const moved = message
        ? message.getBoundingClientRect().top - scroll.getBoundingClientRect().top - request.offsetTop
        : null;
      agreed = moved !== null && Math.abs(moved) <= 1 ? agreed + 1 : 0;
      if (agreed === 0) {
        if (moved !== null) scroll.scrollTop += moved;
        // A scroll that passes the bottom pins the timeline to it.
        unpin();
      }
      frames += 1;
      if (agreed < 2 && frames < MAX_FRAMES) frame = requestAnimationFrame(align);
      else stop();
    };
    stopRef.current?.();
    stopRef.current = stop;
    for (const event of TAKE_OVER_EVENTS) scroll.addEventListener(event, stop, { passive: true });
    frame = requestAnimationFrame(align);
  };
  useTimelineJump({ ...jumpThrough, request, land, settle: () => {} });
}
