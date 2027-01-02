/**
 * The answers of a tied conversation that can be sent again (PAN-7990). An admin picks one, in Overdeck or in a
 * terminal, and `ChatTieRunner.resend` posts it alone: the question before it may be the operator's private one.
 *
 * The list and the later post both read the whole transcript, so an id means the same message in both. Nothing
 * here logs or keeps message text.
 */
import type { ChatMessage } from '@overdeck/contracts';

import { readTieMessages } from './chat-tie-answer.js';
import { cutAnswer } from './delegation-conversations.js';
import { safeGoogleChatText } from './google-chat-text.js';
import { readConversationActivity } from './linear-conversation-activity.js';

/** The most answers that are listed. */
export const RESEND_ANSWERS_MAX = 20;

export interface TieAnswerRow {
  /** The id of the message in the conversation. */
  readonly id: string;
  readonly at: string;
  /** As it would be posted. */
  readonly text: string;
}

/**
 * The last text of each turn, newest first; a turn is what stands between two user messages, oldest first in
 * `messages`. The newest turn has no answer yet while the conversation is `working`. A turn whose last text is an
 * aside to the operator has none (PAN-8481).
 */
export function answersOf(messages: readonly Pick<ChatMessage, 'id' | 'role' | 'text' | 'createdAt' | 'aside'>[], working: boolean): readonly TieAnswerRow[] {
  const answers: TieAnswerRow[] = [];
  let isOpen = working;
  let isTaken = false;
  for (const { id, role, text, createdAt, aside } of messages.toReversed()) {
    if (role === 'user') {
      isOpen = false;
      isTaken = false;
    } else if (role === 'assistant' && !isOpen && !isTaken && text.trim() !== '') {
      isTaken = true;
      if (aside) continue;
      answers.push({ id, at: createdAt, text: safeGoogleChatText(cutAnswer(text)) });
      if (answers.length === RESEND_ANSWERS_MAX) break;
    }
  }
  return answers;
}

/** Throws when the conversation cannot be read. */
export async function readTieAnswers(name: string): Promise<readonly TieAnswerRow[]> {
  const activity = await readConversationActivity(name);
  const messages = await readTieMessages(name, { mode: 'all' });
  return answersOf(messages, activity.kind === 'read' && (activity.isWorking || !activity.turnEnded));
}
