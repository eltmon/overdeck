/** The jump of the message bars: what was asked for last, and how it went (PAN-7204). */
import { useState } from 'react';
import type { TimelineJumpRequest, TimelineJumpState } from '../messagesTimeline/useTimelineJump';
import type { Mark } from './marks';

export interface BarJump {
  request: TimelineJumpRequest | null;
  /** The state of `request`; null until the timeline answered. */
  state: TimelineJumpState | null;
  jumpTo: (mark: Mark) => void;
  settle: (nonce: number, state: TimelineJumpState) => void;
}

export function useBarJump(): BarJump {
  const [request, setRequest] = useState<TimelineJumpRequest | null>(null);
  const [answer, setAnswer] = useState<{ nonce: number; state: TimelineJumpState } | null>(null);
  return {
    request,
    state: answer && answer.nonce === request?.nonce ? answer.state : null,
    jumpTo: ({ messageId, key, kind }) => setRequest((previous) => ({
      // A question in a dialog has no row of its own.
      messageId, key, kind, nonce: (previous?.nonce ?? 0) + 1, ...(kind === 'question' ? { isPlace: true } : {}),
    })),
    settle: (nonce, state) => setAnswer({ nonce, state }),
  };
}
