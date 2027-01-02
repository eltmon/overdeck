/**
 * Which answer belongs to a message from a tied chat place (PAN-7880 D-3, D-4). The delivered text
 * carries the message's own id as a marker, and the answer is the last assistant text after the user row
 * that holds it. Time never decides: the operator talks in the same conversation, and an answer chosen by
 * time could post their private exchange to everybody in the place.
 *
 * `unseen`: no user row holds the marker. `mixed`: something else also spoke to the model, so the text
 * can answer that instead, and it is not posted by itself. The messages show what a person wrote; `chat-tie-turn.ts`
 * finds the rest. Its `text` is for the owner alone, who may send it (PAN-8023 D-8). There time picks the text,
 * because a wrong one reaches nobody.
 * `interrupted`: a person stopped the turn, or it ended on an API error. `none`: the turn wrote no text.
 * `asked`: its last text is an aside, a question or note to the operator alone (PAN-8481). No earlier text takes its
 * place, because the model wrote that before it went on working.
 * Nothing here logs or keeps message text.
 */
import type { ChatMessage, HarnessTranscriptKind } from '@overdeck/contracts';

import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { getHarnessBehavior } from '../../../lib/runtimes/behavior.js';
import { turnOfMessage } from './chat-tie-turn.js';
import { INTERRUPTED } from './conversation/transcript-facts.js';
import { turnEndsOf } from './conversation/turn-ends.js';
import type { ConversationMessagesReadOptions } from './conversation/window.js';
import { cutAnswer } from './delegation-conversations.js';

/** The newest timeline rows of the first read. The limit counts tool calls too, so a long turn pushes our message out of it. */
const FIRST_READ_ROWS = 200;

export interface TieMessage {
  readonly role: string;
  readonly text: string;
  readonly sequence?: number;
  /** ISO time. */
  readonly createdAt?: string;
  /** Written to the operator alone; see `ChatMessage`. */
  readonly aside?: boolean;
}

export type TieAnswer =
  | { readonly kind: 'unseen' | 'none' | 'asked' | 'interrupted' }
  /** `text` is absent when our turn wrote none, and when its last one is an aside. */
  | { readonly kind: 'mixed'; readonly text?: string }
  | { readonly kind: 'answer'; readonly text: string };

/** Reads a conversation's messages, oldest first. It throws when they cannot be read. */
export type TieMessagesReader = (name: string, options: ConversationMessagesReadOptions) => Promise<readonly TieMessage[]>;

function isInterrupt(message: TieMessage | undefined): boolean {
  return message?.role === 'user' && message.text.trimStart().startsWith(INTERRUPTED);
}

function indexOfOurs(messages: readonly TieMessage[], marker: string): number {
  return messages.findIndex((message) => message.role === 'user' && message.text.includes(marker));
}

/** The times at which the turns of a transcript ended, in epoch ms, oldest first. */
export interface TieTurnEnds {
  readonly at: readonly number[];
  /**
   * Claude Code: each record of the last message has the end of the turn, so its thinking ends it before its text
   * does. The end that has the time of a text is the right one.
   */
  readonly onText: boolean;
}

const NO_ENDS: TieTurnEnds = { at: [], onText: false };

/** The text that ended our turn, although something else spoke in it or after it. Without a known end it is the last text. */
function mixedAnswer(ours: TieMessage, after: readonly TieMessage[], { at, onText }: TieTurnEnds): TieAnswer {
  const texts = after.filter((message) => message.role === 'assistant' && message.text.trim() !== '');
  const timeOf = ({ createdAt }: TieMessage): number => Date.parse(createdAt ?? '');
  const later = at.filter((end) => end > timeOf(ours));
  const end = (onText ? later.find((time) => texts.some((text) => timeOf(text) === time)) : undefined) ?? later[0];
  const text = end === undefined ? texts.at(-1) : texts.findLast((message) => timeOf(message) <= end);
  return text === undefined || text.aside ? { kind: 'mixed' } : { kind: 'mixed', text: cutAnswer(text.text) };
}

/** What the messages alone say; they are oldest first. `ends` only picks the text of a mixed turn. */
export function answerTo(messages: readonly TieMessage[], marker: string, ends: TieTurnEnds = NO_ENDS): TieAnswer {
  const ours = indexOfOurs(messages, marker);
  if (ours === -1) return { kind: 'unseen' };
  const after = messages.slice(ours + 1);
  const next = after.find((message) => message.role === 'user');
  if (next !== undefined) return isInterrupt(next) ? { kind: 'interrupted' } : mixedAnswer(messages[ours]!, after, ends);
  const answer = after.findLast((message) => message.role === 'assistant' && message.text.trim() !== '');
  if (answer === undefined) return { kind: 'none' };
  return answer.aside ? { kind: 'asked' } : { kind: 'answer', text: cutAnswer(answer.text) };
}

/** Loaded when used: they bring in the whole conversations route. */
async function readDoors() {
  const [{ getConversationMessagesRead, resolveConversationTranscript }, { conversationReadDependencies }] = await Promise.all([
    import('../../../lib/overdeck/conversation-reads.js'),
    import('../routes/conversations.js'),
  ]);
  return { getConversationMessagesRead, resolveConversationTranscript, conversationReadDependencies };
}

export async function readTieMessages(name: string, options: ConversationMessagesReadOptions): Promise<readonly ChatMessage[]> {
  const { getConversationMessagesRead, conversationReadDependencies } = await readDoors();
  const read = await getConversationMessagesRead(name, conversationReadDependencies, undefined, options);
  const body = read.body as { readonly messages?: readonly ChatMessage[]; readonly error?: unknown } | null;
  // A live session that cannot be resolved answers 200 with an error and no rows.
  if ((read.status !== undefined && read.status >= 300) || body?.error !== undefined || !Array.isArray(body?.messages)) {
    throw new Error('conversation messages unavailable');
  }
  return body.messages;
}

async function transcriptOf(name: string): Promise<string> {
  const { resolveConversationTranscript, conversationReadDependencies } = await readDoors();
  const target = await resolveConversationTranscript(name, conversationReadDependencies, undefined);
  if (target.kind !== 'found') throw new Error('conversation transcript unavailable');
  return target.sessionFile;
}

export async function tieTurnEnds(path: string, kind: HarnessTranscriptKind): Promise<TieTurnEnds> {
  return { at: await turnEndsOf(path, kind), onText: kind === 'claude-jsonl' };
}

async function readTurnEnds(name: string, path: string): Promise<TieTurnEnds> {
  const conversation = getConversationByName(name);
  return conversation === null ? NO_ENDS : tieTurnEnds(path, getHarnessBehavior(conversation.harness).transcriptKind);
}

export interface TieAnswerSources {
  readonly messages: TieMessagesReader;
  /** The path of the conversation's transcript. */
  readonly transcript: (name: string) => Promise<string>;
  /** When the turns in that transcript ended. */
  readonly turnEnds: (name: string, path: string) => Promise<TieTurnEnds>;
}

/** The answer to the marked message; the whole transcript is read only when the newest rows do not hold the message. */
export async function readAnswerTo(
  name: string,
  marker: string,
  { messages: read, transcript, turnEnds }: TieAnswerSources = { messages: readTieMessages, transcript: transcriptOf, turnEnds: readTurnEnds },
): Promise<TieAnswer> {
  let messages = await read(name, { mode: 'latest', limit: FIRST_READ_ROWS });
  if (indexOfOurs(messages, marker) === -1) messages = await read(name, { mode: 'all' });
  const answer = answerTo(messages, marker);
  const at = indexOfOurs(messages, marker);
  if (answer.kind === 'answer') {
    // Read after the messages, so it covers every record that they come from.
    const turn = await turnOfMessage(await transcript(name), marker, messages[at]!.sequence);
    if (turn !== 'foreign') return turn === 'own' ? answer : { kind: 'interrupted' };
  } else if (answer.kind !== 'mixed') return answer;
  // Only the owner sees this text, so the last one will do when the ends cannot be read.
  const ends = await transcript(name).then((path) => turnEnds(name, path)).catch(() => NO_ENDS);
  return mixedAnswer(messages[at]!, messages.slice(at + 1), ends);
}

/** A person stopped the last turn. Its transcript reads as an open turn for ever, because its last row is one of the user side. */
export async function endsInterrupted(name: string, read: TieMessagesReader = readTieMessages): Promise<boolean> {
  return isInterrupt((await read(name, { mode: 'latest', limit: 5 })).at(-1));
}
