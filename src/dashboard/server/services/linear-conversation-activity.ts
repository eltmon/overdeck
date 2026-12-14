/**
 * Reads a mention conversation's turn state for the Linear reply module and the conversation relay
 * (PAN-6149 D-11, D-13). A conversation's turn end comes from its transcript, through the same
 * `summarizeConversationActivity` the shared-session submit queue polls. Ids only: nothing here
 * reads or returns message text.
 */
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { summarizeConversationActivity } from './conversation/activity-summary.js';

export type ConversationActivity =
  | { readonly kind: 'missing' }
  | { readonly kind: 'no-transcript' }
  | { readonly kind: 'read'; readonly isWorking: boolean; readonly turnEnded: boolean; readonly lastMessageId: string | null };

/** The conversation's turn state: `missing` when no conversation has the name, `no-transcript` before its transcript exists. */
export async function readConversationActivity(name: string): Promise<ConversationActivity> {
  const conv = getConversationByName(name);
  if (conv === null) return { kind: 'missing' };
  const file = await resolveSessionFile(conv);
  if (file === null) return { kind: 'no-transcript' };
  const summary = await summarizeConversationActivity(file, { harness: conv.harness });
  return { kind: 'read', isWorking: summary.isWorking, turnEnded: summary.turnEnded, lastMessageId: summary.lastMessageId };
}

/** D-11: the conversation's newest message id before a follow-up is sent; null when none can be read. */
export async function conversationLastMessageId(name: string): Promise<string | null> {
  const activity = await readConversationActivity(name);
  return activity.kind === 'read' ? activity.lastMessageId : null;
}
