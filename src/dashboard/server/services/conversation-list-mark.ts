/**
 * The marks of the conversation list. `GET /api/conversations` gives a page the
 * mark of the list it holds (PAN-7177). `page-status.ts` compares a mark of its own
 * to announce a change (PAN-7355), so that no page has to read the list to learn
 * that nothing happened: it changes exactly when a page would show another list.
 */
import { getMergedConversationList } from './conversation-list-merged.js';
import { createListDelta } from './list-delta.js';

/** One for all pages: it holds one copy of the list. */
export const conversationListSince = createListDelta('name');

const shownSince = createListDelta('name');

/**
 * The mark of what a page shows of the list as it reads it: the first 500 rows, no filter. Every heartbeat of a linked
 * machine moves `machineLastSeenAt` of its rows, and a page shows it only once `machineState` says offline.
 */
export async function conversationListMark(): Promise<string> {
  const rows = await getMergedConversationList(500, 0) as readonly Record<string, unknown>[];
  const { mark } = shownSince(rows.map(({ machineLastSeenAt: _, ...row }) => row), 'new');
  // Then nothing says what changed, and the pages must poll.
  if (mark === null) throw new Error('two conversations have the same name');
  return mark;
}
