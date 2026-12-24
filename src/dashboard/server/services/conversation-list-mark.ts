/**
 * The mark of the conversation list (PAN-7355): one string that changes exactly
 * when a row, or the order of the rows, changed. `GET /api/conversations` gives
 * it to a page, and `page-status.ts` compares it to announce a change, so that no
 * page has to read the list to learn that nothing happened.
 */
import { getMergedConversationList } from './conversation-list-merged.js';
import { createListDelta } from './list-delta.js';

/** One for all pages: it holds one copy of the list. */
export const conversationListSince = createListDelta('name');

/** The mark of the list as a page reads it: the first 500 rows, no filter. */
export async function conversationListMark(): Promise<string> {
  const rows = await getMergedConversationList(500, 0) as readonly Record<string, unknown>[];
  const { mark } = conversationListSince(rows, 'new');
  // Then nothing says what changed, and the pages must poll.
  if (mark === null) throw new Error('two conversations have the same name');
  return mark;
}
