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

export function forkAnchorsFor(messages: readonly ChatMessage[], streaming: boolean, enabled: boolean): ForkAnchors {
  if (!enabled) return NONE;
  const turns = userTurns(messages);
  const anchorIds = new Set(turns.map((turn) => turn.anchorId));
  if (streaming && turns.length > 0) anchorIds.delete(turns[turns.length - 1]!.anchorId);
  return { anchorIds, lastRowId: anchorIds.size > 0 ? lastServerRowId(messages) : null };
}
