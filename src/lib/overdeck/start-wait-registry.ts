/**
 * What each waiting conversation waits for right now (PAN-8169), as the start driver of this process
 * last saw it. Memory only: the row's `awaiting_start` says whether it waits, and after a restart the
 * driver finds out the rest within seconds.
 */
import type { ConversationStartWait } from '@overdeck/contracts';

import type { LegacyConversation } from './conversations.js';
import { AWAITING_START_CHANGE_ACCOUNT, AWAITING_START_FAILED, UNCHECKED_DELIVERY } from './kept-start.js';
import { accountWait, startFailedWait, uncheckedDeliveryWait } from './start-readiness.js';

const waits = new Map<string, ConversationStartWait>();

const NOT_CHECKED_YET: ConversationStartWait = { state: 'starting', line: 'Starting', action: null };

/** Returns whether the value changed. Null forgets the conversation. */
export function setStartWait(name: string, wait: ConversationStartWait | null): boolean {
  const before = waits.get(name);
  if (wait === null) return waits.delete(name);
  if (before && JSON.stringify(before) === JSON.stringify(wait)) return false;
  waits.set(name, wait);
  return true;
}

/** Null: the conversation does not wait, or it was stopped or archived. */
export function readStartWait(
  conv: Pick<LegacyConversation, 'name' | 'awaitingStart' | 'status' | 'archivedAt' | 'harness' | 'spawnError'>,
): ConversationStartWait | null {
  if (!conv.awaitingStart || conv.status !== 'active' || conv.archivedAt) return null;
  // Only a person ends it, so no driver has anything to find out.
  if (conv.awaitingStart === AWAITING_START_CHANGE_ACCOUNT) return accountWait();
  const known = waits.get(conv.name);
  if (conv.awaitingStart !== AWAITING_START_FAILED) return known ?? NOT_CHECKED_YET;
  if (known?.state === 'failed') return known;
  return conv.spawnError === UNCHECKED_DELIVERY ? uncheckedDeliveryWait() : startFailedWait(conv.harness, conv.spawnError);
}
