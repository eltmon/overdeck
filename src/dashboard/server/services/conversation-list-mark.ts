/**
 * The marks of the conversation list. `GET /api/conversations` gives a page the
 * mark of the list it holds (PAN-7177). `page-status.ts` compares a mark of its own
 * to announce a change (PAN-7355), so that no page has to read the list to learn
 * that nothing happened: it changes exactly when a page would show another list.
 */
import { createListDelta } from './list-delta.js';

/**
 * One for all pages: it holds one copy of the list. Every heartbeat of a linked machine moves `machineLastSeenAt` of its
 * rows, so that field alone sends no row (PAN-7186). The change of `machineState` to offline sends it with its latest time.
 */
export const conversationListSince = createListDelta('name', undefined, 'machineLastSeenAt');

const shownSince = createListDelta('name');

/**
 * The mark of what a page shows of these rows, which are the list as a page reads it. Every heartbeat of a linked
 * machine moves `machineLastSeenAt` of its rows, and a page shows it only once `machineState` says offline.
 */
export function conversationListMark(rows: readonly Record<string, unknown>[]): string {
  const { mark } = shownSince(rows.map(({ machineLastSeenAt: _, ...row }) => row), 'new');
  // Then nothing says what changed, and the pages must poll.
  if (mark === null) throw new Error('two conversations have the same name');
  return mark;
}
