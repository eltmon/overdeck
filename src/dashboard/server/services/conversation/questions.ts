/**
 * "My questions" of one conversation (PAN-7670), for every harness. A Claude transcript is read by a worker
 * through the stored index. For the others, the server already holds every message, and the same rules run on them.
 */
import type { ChatMessage, ConversationQuestions, HarnessTranscriptKind } from '@overdeck/contracts';
import { userMessageText } from '@overdeck/contracts';
import { newestTurnEndSince } from '../../../../lib/agents/transcript-turn-end.js';
import { matchQuestions, type ConversationFact } from '../../../../lib/overdeck/conversation-questions/match.js';
import { readAnswer } from '../../../../lib/overdeck/conversation-questions/text.js';
import { canBeUnread } from '../../../../lib/overdeck/conversation-read-state.js';
import { newAnswerRule } from '../../../../lib/overdeck/conversation-seen-answers.js';
import { getCachedMessages, isClaudeSessionFile, resolveSessionFile } from '../../../../lib/overdeck/conversation-reads.js';
import type { getConversationByName } from '../../../../lib/overdeck/conversations.js';
import { withMessageKinds } from '../../../../lib/overdeck/message-kinds.js';
import { firstRecordedSenderAt } from '../../../../lib/overdeck/message-origins.js';
import { getHarnessBehavior } from '../../../../lib/runtimes/behavior.js';
import { runDashboardDbJob } from '../dashboard-db-task.js';
import type { QuestionsJobInput, QuestionsJobResult } from './questions-job.js';

const NO_QUESTIONS: QuestionsJobResult = { complete: true, rows: [] };

export const readClaudeQuestions = (input: QuestionsJobInput): Promise<QuestionsJobResult> =>
  runDashboardDbJob<QuestionsJobResult>('conversationQuestions', input);

/** An answer is the last text of a turn that ended: the next message follows it, or `isOver` says so. */
async function factsOfMessages(messages: readonly ChatMessage[], isOver: (last: ChatMessage) => Promise<boolean>): Promise<ConversationFact[]> {
  const facts: ConversationFact[] = [];
  let last: { message: ChatMessage; position: number } | null = null;
  const addAnswer = (): void => {
    const answer = last && readAnswer(last.message.text);
    if (last && answer) facts.push({ messageId: last.message.id, position: last.position, at: last.message.createdAt, kind: 'answer', answer });
    last = null;
  };
  for (const [index, message] of messages.entries()) {
    const position = message.sequence ?? index;
    if (message.role === 'user') {
      addAnswer();
      const from = message.kind === 'typed' || message.kind === 'agent' ? message.kind : 'other';
      facts.push({ messageId: message.id, position, at: message.createdAt, kind: 'message', from, text: userMessageText(message.text) });
    } else if (message.role === 'assistant' && message.text.trim()) {
      last = { message, position };
    }
  }
  if (last && await isOver((last as { message: ChatMessage }).message)) addAnswer();
  return facts;
}

/** The questions in the parsed messages of a harness without a stored index. */
export async function questionsOfMessages(
  parsed: readonly ChatMessage[],
  source: { path: string; transcriptKind: HarnessTranscriptKind; session: string; isHandoff: boolean; seenIn: string | null },
): Promise<QuestionsJobResult> {
  const handoffMessageId = source.isHandoff ? parsed.find((message) => message.role === 'user')?.id : undefined;
  const messages = withMessageKinds(source.session, parsed, handoffMessageId === undefined ? {} : { handoffMessageId });
  const facts = await factsOfMessages(messages, async (last) =>
    await newestTurnEndSince(source.path, source.transcriptKind, Date.parse(last.createdAt) - 1) !== null);
  return { complete: true, rows: matchQuestions(facts, {
    sendersSince: firstRecordedSenderAt(), ...(source.seenIn === null ? {} : { isNew: newAnswerRule(source.seenIn) }),
  }) };
}

export async function readConversationQuestions(
  conv: NonNullable<ReturnType<typeof getConversationByName>>,
): Promise<ConversationQuestions> {
  const path = await resolveSessionFile(conv);
  const tracksSeen = canBeUnread(conv);
  const source = { session: conv.tmuxSession, isHandoff: conv.handoffDocPath !== null, seenIn: tracksSeen ? conv.name : null };
  const read = async (): Promise<QuestionsJobResult> => {
    if (!path) return NO_QUESTIONS;
    if (isClaudeSessionFile(path)) return readClaudeQuestions({ path, ...source });
    const { messages } = await getCachedMessages(path, false);
    return questionsOfMessages(messages, { path, transcriptKind: getHarnessBehavior(conv.harness).transcriptKind, ...source });
  };
  return { ...await read(), tracksSeen };
}
