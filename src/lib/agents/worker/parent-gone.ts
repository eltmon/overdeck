/**
 * Whether the parent of a worker that runs elsewhere has ended (PAN-4651), so
 * that its follower stops the worker.
 */
import { getConversationByTmuxSession } from '../../overdeck/conversations.js';
import { isAlive, isConfirmedDead } from '../liveness.js';

/** Agent parents by the liveness oracle, conversation parents by their row; anything else never cascades. */
export async function defaultParentGone(parentId: string): Promise<boolean | null> {
  if (parentId.startsWith('agent-')) return isConfirmedDead(await isAlive(parentId));
  if (parentId.startsWith('conv-')) {
    const conversation = getConversationByTmuxSession(parentId);
    return conversation ? conversation.archivedAt !== null || conversation.status === 'ended' : false;
  }
  return null;
}
