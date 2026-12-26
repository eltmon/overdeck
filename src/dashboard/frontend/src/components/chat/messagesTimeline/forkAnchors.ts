// PAN-5852 D-23: which assistant rows offer Fork from this response. Pure.
import { lastServerRowId, userTurns } from '@overdeck/contracts';
import type { ChatMessage } from '../chat-types';

export interface ForkAnchors {
  /** Last assistant row of each finished turn; the turn in progress is excluded while streaming. */
  anchorIds: ReadonlySet<string>;
  /** D-6: the last server row rendered, sent back as expectedLastRowId. */
  lastRowId: string | null;
}

const NONE: ForkAnchors = { anchorIds: new Set(), lastRowId: null };

/**
 * The timeline renders for every frame of a scroll, and the anchors go through every message. With
 * 20,000 messages that took two thirds of a frame, so the answer for a list is kept (PAN-7204).
 */
const known = new WeakMap<readonly ChatMessage[], { streaming: boolean; anchors: ForkAnchors }>();

export function forkAnchorsFor(messages: readonly ChatMessage[], streaming: boolean, enabled: boolean): ForkAnchors {
  if (!enabled) return NONE;
  const last = known.get(messages);
  if (last?.streaming === streaming) return last.anchors;
  const turns = userTurns(messages);
  const anchorIds = new Set(turns.map((turn) => turn.anchorId));
  if (streaming && turns.length > 0) anchorIds.delete(turns[turns.length - 1]!.anchorId);
  const anchors = { anchorIds, lastRowId: anchorIds.size > 0 ? lastServerRowId(messages) : null };
  known.set(messages, { streaming, anchors });
  return anchors;
}
