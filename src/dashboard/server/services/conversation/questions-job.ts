/** The worker job behind "My questions" of a Claude transcript (PAN-7670): one index step, then the rules on its facts. */
import type { QuestionRow } from '@overdeck/contracts';
import { matchQuestions, type ConversationFact } from '../../../../lib/overdeck/conversation-questions/match.js';
import { listDoneQuestions } from '../../../../lib/overdeck/conversation-done-questions.js';
import { newAnswerRule } from '../../../../lib/overdeck/conversation-seen-answers.js';
import { getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { withOutlineSenders } from '../../../../lib/overdeck/message-kinds.js';
import { firstRecordedSenderAt } from '../../../../lib/overdeck/message-origins.js';
import { listTranscriptFacts } from './transcript-facts.js';
import { listTranscriptOutline, updateTranscriptIndex } from './transcript-index.js';

export interface QuestionsJobInput {
  path: string;
  /** Where the messages were delivered. */
  session: string;
  /** The first message of the conversation is a handoff. */
  isHandoff: boolean;
  /** The conversation whose seen answers are stored. Null: nothing is new. */
  seenIn: string | null;
  /** The conversation whose questions back can be marked Done. Null for an agent session. */
  doneIn: string | null;
}

export interface QuestionsJobResult {
  /** False while there is more to read: call again. */
  complete: boolean;
  rows: QuestionRow[];
}

export async function conversationQuestionsJob({ path, session, isHandoff, seenIn, doneIn }: QuestionsJobInput): Promise<QuestionsJobResult> {
  const step = await updateTranscriptIndex(path);
  // The rows of a deleted file may still be stored.
  if (step.transcript === null) return { complete: true, rows: [] };
  const outline = listTranscriptOutline(path);
  const handoffMessageId = isHandoff ? outline.find((row) => row.kind !== 'compaction')?.messageId : undefined;
  const senders = new Map(withOutlineSenders(session, outline, handoffMessageId === undefined ? {} : { handoffMessageId })
    .map((row) => [row.position, row.kind]));
  const facts = listTranscriptFacts(getOverdeckDatabase(), path).map((fact): ConversationFact => {
    const at = fact.at ?? '';
    if (fact.kind !== 'message') return { ...fact, at };
    const kind = senders.get(fact.position);
    return { ...fact, at, from: kind === 'typed' || kind === 'agent' ? kind : 'other' };
  });
  return { complete: step.complete, rows: matchQuestions(facts, {
    sendersSince: firstRecordedSenderAt(),
    ...(seenIn === null ? {} : { isNew: newAnswerRule(seenIn) }),
    ...(doneIn === null ? {} : { done: listDoneQuestions(doneIn) }),
  }) };
}
