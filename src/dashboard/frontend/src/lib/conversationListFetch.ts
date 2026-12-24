/** conversationListFetch (PAN-7177) — the one reader of the plain `GET /api/conversations`: only what changed since its last read. */
import type { Conversation } from '../components/CommandDeck/conversation-types';
import { createListReader } from './listDeltaFetch';

export const fetchConversations = createListReader<Conversation>({
  path: '/api/conversations',
  keyOf: (row) => row.name,
  rowsOf: (body) => body as Conversation[],
  failure: 'Failed to fetch conversations',
});
