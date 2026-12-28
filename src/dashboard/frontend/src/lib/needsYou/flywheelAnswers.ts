/**
 * PAN-7710: the operator's answers to the Flywheel's needs-you items, sent from this tab.
 *
 * An answer is an ordinary message to the Flywheel conversation. Its id comes from the item, so
 * the message door's receipts deliver one answer per item, whichever tab or device sends it.
 * An answer that the door refused does not count: the next one replaces it (`replaceRefused`).
 * Whether an item is answered is read from the transcript (`row.answer`); this store only covers
 * the time until then. UI state only: in memory, never persisted, never pipeline state.
 */
import { create } from 'zustand';
import { needsYouAnswerMessage, type FlywheelNeedsYouRow } from '@overdeck/contracts';

import { MessageSendError, sendConversationMessage } from '../composerSend';

// Inlined, as in ../flywheelNeedsYou: ../flywheelApi would close an import cycle.
const FLYWHEEL_CONVERSATION_NAME = 'conv-flywheel';

export type AnswerableRow = Pick<FlywheelNeedsYouRow, 'key' | 'text' | 'firstRaisedAt' | 'answer'>;

export interface FlywheelAnswerState {
  state: 'open' | 'sending' | 'sent';
  text?: string;
  error?: string;
}

const useFlywheelAnswers = create<Record<string, FlywheelAnswerState & { attempt: number }>>(() => ({}));

/** 32-bit FNV-1a, base 36. */
function hash(value: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) h = Math.imul(h ^ value.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

/** One request of the loop: the same words raised again later are a new one. */
function requestId(row: AnswerableRow): string {
  return `nya-${Date.parse(row.firstRaisedAt ?? '') || 0}-${hash(row.key)}`;
}

const UNKNOWN = 'It is not known whether this arrived. Look at the conversation before you send it again.';

/** What the card says after a failed send, and whether the next try needs a new id. */
function failure(error: unknown): { error: string; newId: boolean } {
  const send = error instanceof MessageSendError ? error : null;
  if (send?.code === 'different-send') {
    return { error: 'Another answer to this was sent first, so yours was not sent. Look at the conversation.', newId: false };
  }
  // No answer from the server: the receipt decides whether a second try delivers.
  if (!send || send.status === undefined) return { error: UNKNOWN, newId: false };
  // The door keeps this answer under the id that got it.
  if (send.deliveryUnknown) return { error: UNKNOWN, newId: true };
  return { error: `Not sent: ${send.reason ?? send.message}`, newId: false };
}

export async function sendFlywheelAnswer(row: AnswerableRow, text: string): Promise<void> {
  const id = requestId(row);
  const now = useFlywheelAnswers.getState()[id];
  if (row.answer || now?.state === 'sending' || now?.state === 'sent') return;
  const attempt = now?.attempt ?? 0;
  const put = (state: FlywheelAnswerState, next = attempt): void => useFlywheelAnswers.setState({ [id]: { ...state, attempt: next } });
  put({ state: 'sending', text });
  try {
    await sendConversationMessage(FLYWHEEL_CONVERSATION_NAME, needsYouAnswerMessage(row.text, text), undefined, undefined, undefined, {
      clientMessageId: `${id}-${attempt}`, replaceRefused: true,
    });
    put({ state: 'sent', text });
  } catch (error) {
    const { error: sentence, newId } = failure(error);
    put({ state: 'open', text, error: sentence }, newId ? attempt + 1 : attempt);
  }
}

/** The transcript wins over what this tab sent. */
export function useFlywheelAnswer(row: AnswerableRow): FlywheelAnswerState {
  const local = useFlywheelAnswers((answers) => answers[requestId(row)]);
  return row.answer ? { state: 'sent', text: row.answer.text } : local ?? { state: 'open' };
}

/** Test seam. */
export function resetFlywheelAnswers(): void {
  useFlywheelAnswers.setState({}, true);
}
