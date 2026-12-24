/**
 * page-status-announced (PAN-7355) — the answers of `page-status.ts` that replaced
 * the polls of the Command Deck and its sidebar.
 *
 * For a `large` one the stream sends only its name, and the page reads the answer's
 * own route, which keeps its own access rule. What `read` returns for it never
 * leaves the server: it is only what counts as a change. So it holds the parts that
 * a page shows, and leaves out what moves by itself, such as a duration or a load.
 *
 * `everyMs` is at most the interval of the poll that the source replaced, so new
 * data shows as fast as before. The modules are imported on first use, as in
 * `page-status.ts`; none of them may import that file.
 */
import type { WatchedSource } from './watched-reads.js';

/** The route that a page reads after a change. Its access rule decides who learns that it changed from `GET /api/page-status`. */
export const ANNOUNCED_ROUTES = {
  conversations: '/api/conversations',
  scheduledMessages: '/api/conversations/-/scheduled-messages',
} as const;

export const announcedSources: Record<keyof typeof ANNOUNCED_ROUTES, WatchedSource> = {
  conversations: { everyMs: 10_000, large: true, read: async () => (await import('./conversation-list-mark.js')).conversationListMark() },
  // One small query. The page compares the stamp of the conversation it shows.
  scheduledMessages: { everyMs: 10_000, read: async () => (await import('../../../lib/overdeck/conversation-scheduled-messages.js')).scheduledMessageStamps() },
};
