/**
 * PAN-7057: a conversation's messages say when its last tool call still waits
 * for approval. Without it a reader, above all the conversation that started
 * this one, takes the last message for the end of the work.
 */
import { resolveConversationKey, type ConversationReadResult } from '../../../lib/overdeck/conversation-reads.js';
import { approvalWaits } from '../../../lib/overdeck/conversation-approval-waits.js';

export async function withApprovalWait(
  key: string,
  read: ConversationReadResult,
  waits: () => Promise<ReadonlyMap<string, string>> = approvalWaits,
): Promise<ConversationReadResult> {
  if (read.status !== undefined || read.body === null || typeof read.body !== 'object' || Array.isArray(read.body)) return read;
  const name = resolveConversationKey(key)?.name;
  const since = name === undefined ? undefined : (await waits()).get(name);
  return since === undefined ? read : { ...read, body: { ...read.body, approvalWaitingSince: since } };
}
