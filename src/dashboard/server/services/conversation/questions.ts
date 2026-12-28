/**
 * "My questions" of one conversation (PAN-7670), for every harness. A Claude transcript is read by a worker
 * through the stored index. For the others, the same rules run on the messages that the server holds, and on the
 * older ones of a very long Codex conversation, which are read from its file.
 */
import type { ChatMessage, ConversationQuestions, HarnessTranscriptKind } from '@overdeck/contracts';
import { userMessageText } from '@overdeck/contracts';
import { matchQuestions, type ConversationFact } from '../../../../lib/overdeck/conversation-questions/match.js';
import { readAnswer } from '../../../../lib/overdeck/conversation-questions/text.js';
import { listDoneQuestions } from '../../../../lib/overdeck/conversation-done-questions.js';
import { canBeUnread } from '../../../../lib/overdeck/conversation-read-state.js';
import { newAnswerRule } from '../../../../lib/overdeck/conversation-seen-answers.js';
import { getCachedMessages, isClaudeSessionFile, resolveSessionFile } from '../../../../lib/overdeck/conversation-reads.js';
import type { getConversationByName } from '../../../../lib/overdeck/conversations.js';
import { withMessageKinds } from '../../../../lib/overdeck/message-kinds.js';
import { firstRecordedSenderAt } from '../../../../lib/overdeck/message-origins.js';
import { getHarnessBehavior } from '../../../../lib/runtimes/behavior.js';
import { runDashboardDbJob } from '../dashboard-db-task.js';
import { readRowsBefore } from './codex-transcript-ranges.js';
import type { QuestionsJobInput, QuestionsJobResult } from './questions-job.js';
import { OLDER_PAGE_READ_MAX_BYTES } from './tool-result-bounds.js';
import { MESSAGE_CHARS } from './transcript-facts.js';
import { turnEndsOf } from './turn-ends.js';

const NO_QUESTIONS: QuestionsJobResult = { complete: true, rows: [] };

export const readClaudeQuestions = (input: QuestionsJobInput): Promise<QuestionsJobResult> =>
  runDashboardDbJob<QuestionsJobResult>('conversationQuestions', input);

const OLDER_MAX_FILES = 8;
/** The messages before the window of a file. The window moves only once in a few MB, so they are seldom read again. */
const olderMessages = new Map<string, { before: number; messages: Promise<ChatMessage[]> }>();

async function readOlderMessages(path: string, historyStart: number): Promise<ChatMessage[]> {
  const pages: ChatMessage[][] = [];
  for (let before = historyStart; before > 0;) {
    const { messages, rangeStart } = await readRowsBefore(path, before, Infinity, { stepBytes: OLDER_PAGE_READ_MAX_BYTES });
    pages.unshift(messages);
    before = rangeStart;
  }
  return pages.flat();
}

function messagesBefore(path: string, historyStart: number): Promise<ChatMessage[]> {
  const known = olderMessages.get(path);
  if (known?.before === historyStart) return known.messages;
  const messages = readOlderMessages(path, historyStart);
  olderMessages.set(path, { before: historyStart, messages });
  messages.catch(() => olderMessages.delete(path));
  if (olderMessages.size > OLDER_MAX_FILES) olderMessages.delete(olderMessages.keys().next().value!);
  return messages;
}

/**
 * An answer is the last text of a turn that ended. A text before an interrupt, or before a message that came while
 * the agent worked, is a progress note.
 */
function factsOfMessages(messages: readonly ChatMessage[], turnEnds: readonly number[]): ConversationFact[] {
  const facts: ConversationFact[] = [];
  let last: { message: ChatMessage; position: number } | null = null;
  let next = 0;
  const endTurns = (isBefore: (end: number) => boolean): void => {
    for (; next < turnEnds.length && isBefore(turnEnds[next]!); next += 1) {
      if (!last || turnEnds[next]! < Date.parse(last.message.createdAt)) continue;
      const { message, position } = last;
      const answer = readAnswer(message.text);
      if (answer) facts.push({ messageId: message.id, position, at: message.createdAt, kind: 'answer', answer });
      last = null;
    }
  };
  for (const [index, message] of messages.entries()) {
    const position = message.sequence ?? index;
    const at = Date.parse(message.createdAt);
    if (message.role === 'user') {
      endTurns((end) => end <= at);
      last = null;
      const from = message.kind === 'typed' || message.kind === 'agent' ? message.kind : 'other';
      facts.push({ messageId: message.id, position, at: message.createdAt, kind: 'message', from, text: userMessageText(message.text).slice(0, MESSAGE_CHARS) });
    } else if (message.role === 'assistant' && message.text.trim()) {
      // A record can end the turn and have its text.
      endTurns((end) => end < at);
      last = { message, position };
    }
  }
  endTurns(() => true);
  return facts;
}

/** The questions in the parsed messages of a harness without a stored index. */
export async function questionsOfMessages(
  { messages: loaded, historyStartOffset = 0 }: { messages: readonly ChatMessage[]; historyStartOffset?: number | undefined },
  source: { path: string; transcriptKind: HarnessTranscriptKind; session: string; isHandoff: boolean; seenIn: string | null; doneIn: string | null },
): Promise<QuestionsJobResult> {
  const parsed = historyStartOffset > 0 ? [...await messagesBefore(source.path, historyStartOffset), ...loaded] : loaded;
  const handoffMessageId = source.isHandoff ? parsed.find((message) => message.role === 'user')?.id : undefined;
  const messages = withMessageKinds(source.session, parsed, handoffMessageId === undefined ? {} : { handoffMessageId });
  const facts = factsOfMessages(messages, await turnEndsOf(source.path, source.transcriptKind));
  return { complete: true, rows: matchQuestions(facts, {
    sendersSince: firstRecordedSenderAt(),
    ...(source.seenIn === null ? {} : { isNew: newAnswerRule(source.seenIn) }),
    ...(source.doneIn === null ? {} : { done: listDoneQuestions(source.doneIn) }),
  }) };
}

export async function readConversationQuestions(
  conv: NonNullable<ReturnType<typeof getConversationByName>>,
): Promise<ConversationQuestions> {
  const path = await resolveSessionFile(conv);
  const tracksSeen = canBeUnread(conv);
  const source = { session: conv.tmuxSession, isHandoff: conv.handoffDocPath !== null, seenIn: tracksSeen ? conv.name : null, doneIn: conv.name };
  const read = async (): Promise<QuestionsJobResult> => {
    if (!path) return NO_QUESTIONS;
    if (isClaudeSessionFile(path)) return readClaudeQuestions({ path, ...source });
    return questionsOfMessages(await getCachedMessages(path, false), { path, transcriptKind: getHarnessBehavior(conv.harness).transcriptKind, ...source });
  };
  return { ...await read(), tracksSeen };
}
