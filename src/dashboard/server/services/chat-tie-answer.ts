/**
 * Which answer belongs to a message from a tied chat place (PAN-7880 D-3, D-4). The delivered text
 * carries the message's own id as a marker, and the answer is the last assistant text after the user row
 * that holds it. Time never decides: the operator talks in the same conversation, and an answer chosen by
 * time could post their private exchange to everybody in the place.
 *
 * `unseen`: no user row holds the marker. `mixed`: another user row follows it, so nobody can say whose
 * answer the text is. `interrupted`: that row says that a person stopped the turn. `none`: the turn wrote no
 * text. Nothing here logs or keeps message text.
 */
import { INTERRUPTED } from './conversation/transcript-facts.js';
import type { ConversationMessagesReadOptions } from './conversation/window.js';
import { cutAnswer } from './delegation-conversations.js';

/** The newest timeline rows of the first read. The limit counts tool calls too, so a long turn pushes our message out of it. */
const FIRST_READ_ROWS = 200;

export interface TieMessage {
  readonly role: string;
  readonly text: string;
}

export type TieAnswer = { readonly kind: 'unseen' | 'none' | 'mixed' | 'interrupted' } | { readonly kind: 'answer'; readonly text: string };

/** Reads a conversation's messages, oldest first. It throws when they cannot be read. */
export type TieMessagesReader = (name: string, options: ConversationMessagesReadOptions) => Promise<readonly TieMessage[]>;

function isInterrupt(message: TieMessage | undefined): boolean {
  return message?.role === 'user' && message.text.trimStart().startsWith(INTERRUPTED);
}

/** `messages` are oldest first. */
export function answerTo(messages: readonly TieMessage[], marker: string): TieAnswer {
  const ours = messages.findIndex((message) => message.role === 'user' && message.text.includes(marker));
  if (ours === -1) return { kind: 'unseen' };
  const after = messages.slice(ours + 1);
  const next = after.find((message) => message.role === 'user');
  if (next !== undefined) return { kind: isInterrupt(next) ? 'interrupted' : 'mixed' };
  const answer = after.findLast((message) => message.role === 'assistant' && message.text.trim() !== '');
  return answer === undefined ? { kind: 'none' } : { kind: 'answer', text: cutAnswer(answer.text) };
}

async function readMessages(name: string, options: ConversationMessagesReadOptions): Promise<readonly TieMessage[]> {
  const [{ getConversationMessagesRead }, { conversationReadDependencies }] = await Promise.all([
    import('../../../lib/overdeck/conversation-reads.js'),
    import('../routes/conversations.js'),
  ]);
  const read = await getConversationMessagesRead(name, conversationReadDependencies, undefined, options);
  const body = read.body as { readonly messages?: readonly TieMessage[]; readonly error?: unknown } | null;
  // A live session that cannot be resolved answers 200 with an error and no rows.
  if ((read.status !== undefined && read.status >= 300) || body?.error !== undefined || !Array.isArray(body?.messages)) {
    throw new Error('conversation messages unavailable');
  }
  return body.messages;
}

/** The answer to the marked message; the whole transcript is read only when the newest rows do not hold the message. */
export async function readAnswerTo(name: string, marker: string, read: TieMessagesReader = readMessages): Promise<TieAnswer> {
  const newest = answerTo(await read(name, { mode: 'latest', limit: FIRST_READ_ROWS }), marker);
  return newest.kind === 'unseen' ? answerTo(await read(name, { mode: 'all' }), marker) : newest;
}

/** A person stopped the last turn. Its transcript reads as an open turn for ever, because its last row is one of the user side. */
export async function endsInterrupted(name: string, read: TieMessagesReader = readMessages): Promise<boolean> {
  return isInterrupt((await read(name, { mode: 'latest', limit: 5 })).at(-1));
}
