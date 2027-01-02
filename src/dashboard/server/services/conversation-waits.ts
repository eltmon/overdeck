/**
 * Whether a conversation waits for its operator, for the services that post its answer where others read it
 * (PAN-8481): the connected chat places (`chat-tie-doors.ts`) and Linear (`linear-conversation-relay.ts`).
 *
 * - `pendingAsksOf` counts what stands between the turn and its answer: the blocking questions and the permission
 *   requests. A session that ended at a question leaves it in the transcript as its last words, so that one counts
 *   too, unless `/clear` gave the conversation a successor.
 * - `hasOpenQuestion` knows a question that was asked without stopping. One whose answer is on its way still counts,
 *   because the transcript does not show the answer yet.
 *
 * Both throw when they cannot tell. Nothing here logs or returns the text of a question.
 */
import { scanPendingInputs } from '../../../lib/agent-enrichment.js';
import { listLiveAgentQuestions } from '../../../lib/overdeck/agent-question-records.js';
import { conversationSessionAlive } from '../../../lib/overdeck/conversation-liveness.js';
import { getConversationByName, type LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { type ChatAskSources, createChatAskSources, holdsTurn } from './chat-ask-sources.js';

export interface ConversationWaitDeps {
  readonly read: ChatAskSources['read'];
  conversation(name: string): LegacyConversation | null;
  sessionAlive(conversation: LegacyConversation): Promise<boolean>;
  transcript(conversation: LegacyConversation): Promise<string | null>;
  /** How many questions the transcript ends at. */
  questionsIn(transcript: string): Promise<number>;
}

const LIVE: ConversationWaitDeps = {
  read: createChatAskSources('a connected chat').read,
  conversation: getConversationByName,
  sessionAlive: async ({ status, tmuxSession }) => status !== 'ended' && (await conversationSessionAlive(tmuxSession)),
  transcript: async (conversation) => (await import('../../../lib/overdeck/conversation-reads.js')).resolveSessionFile(conversation),
  questionsIn: async (transcript) => (await scanPendingInputs(transcript)).askUserQuestions.length,
};

export async function pendingAsksOf(name: string, deps: ConversationWaitDeps = LIVE): Promise<number> {
  const waiting = (await deps.read({ kind: 'conversation', name, issueId: null }, [])).filter(({ ref }) => holdsTurn(ref));
  if (waiting.length > 0) return waiting.length;
  const conversation = deps.conversation(name);
  if (conversation === null || conversation.clearedToConvId !== null || (await deps.sessionAlive(conversation))) return 0;
  const transcript = await deps.transcript(conversation);
  return transcript === null ? 0 : deps.questionsIn(transcript);
}

export function hasOpenQuestion(name: string): boolean {
  return listLiveAgentQuestions().some(({ askerKind, askerId }) => askerKind === 'conversation' && askerId === name);
}
