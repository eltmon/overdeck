/**
 * PAN-5852 D-27: the one server reader of a conversation's parsed rows for Edit from
 * here and Fork from here. It reads the same cached parse the messages route serves,
 * so the ids the client clicked are the ids the server resolves.
 */
import type { ChatMessage, CompactBoundary, WorkLogEntry } from '@overdeck/contracts';

import type { LegacyConversation } from '../overdeck/conversations.js';
import { getCachedMessages, resolveSessionFile } from '../overdeck/conversation-reads.js';
import { isCompacting } from '../../dashboard/server/services/conversation-compaction.js';

export interface ConversationRows {
  sessionFile: string;
  messages: ChatMessage[];
  workLog: WorkLogEntry[];
  compactBoundaries: CompactBoundary[];
  compacting: boolean;
}

/** The conversation's current transcript rows, or null when it has no transcript file. */
export async function readConversationRows(conv: LegacyConversation): Promise<ConversationRows | null> {
  const sessionFile = await resolveSessionFile(conv);
  if (!sessionFile) return null;
  const parsed = await getCachedMessages(sessionFile, false).catch(() => null);
  if (!parsed) return null;
  return {
    sessionFile,
    messages: [...parsed.messages],
    workLog: [...parsed.workLog],
    compactBoundaries: [...(parsed.compactBoundaries ?? [])],
    compacting: isCompacting(sessionFile),
  };
}
