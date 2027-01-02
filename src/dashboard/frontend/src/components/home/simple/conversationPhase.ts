/**
 * PAN-8319 (D-13, D-15): what the simple conversation shows, read from the row and the transcript. Pure.
 */
import { userMessageText } from '@overdeck/contracts';
import { isConversationWorking, TURN_END_ERROR_LABELS } from '../../../lib/workingPhase';
import type { ChatMessage, WorkLogEntry } from '../../chat/chat-types';
import type { Conversation } from '../../CommandDeck/conversation-types';

export type ConversationPhase = 'question' | 'failed' | 'working' | 'ready' | 'answered';

type Row = Pick<Conversation, 'sessionAlive' | 'spawnError' | 'providerError'>;

export interface Transcript {
  messages: readonly ChatMessage[];
  workLog: readonly WorkLogEntry[];
}

const timeOf = (at: string | undefined): number => Date.parse(at ?? '');
const endOf = (message: ChatMessage | undefined): number => timeOf(message?.completedAt ?? message?.createdAt);

/** What a person wrote, and not a program in their name. */
const isSaid = (message: ChatMessage): boolean =>
  message.role === 'user' && !message.localCommand && (message.kind === undefined || message.kind === 'typed');

/** A sent message that the transcript does not have yet. */
const isOnItsWay = (message: ChatMessage | undefined): boolean =>
  message?.deliveryState !== undefined && message.deliveryState !== 'first-message';

/** The transcript ends in the middle of a turn. */
function isOpen({ messages, workLog }: Transcript): boolean {
  const last = messages[messages.length - 1];
  const work = workLog[workLog.length - 1];
  if (!last) return true;
  if (last.role === 'user' && !last.localCommand) return true;
  if (last.role === 'assistant' && !last.completedAt) return true;
  return work?.tone === 'tool' && timeOf(work.createdAt) > endOf(last);
}

/** An error ended the last turn, and nobody has written since. */
function hasFailed(row: Row, transcript: Transcript): boolean {
  const { messages, workLog } = transcript;
  const last = messages[messages.length - 1];
  if (isOnItsWay(last)) return false;
  if (row.spawnError) return true;
  // The first message, which the transcript does not have yet.
  if (last?.firstMessage) return last.firstMessage.status === 'unsent' || (last.firstMessage.status === 'missing' && !row.sessionAlive);
  const work = workLog[workLog.length - 1];
  if (work?.tone === 'error' && TURN_END_ERROR_LABELS.has(work.label) && !(timeOf(work.createdAt) < endOf(last))) return true;
  const said = messages.filter((message) => message.role === 'user').at(-1);
  if (row.providerError && !(timeOf(row.providerError.at) < timeOf(said?.createdAt))) return true;
  return !row.sessionAlive && messages.length > 0 && isOpen(transcript);
}

/** By the transcript alone: a quiet turn goes on for as long as it takes. */
export function transcriptWorks(row: Row, transcript: Transcript, now: number): boolean {
  return isOnItsWay(transcript.messages.at(-1))
    || isOpen(transcript)
    || isConversationWorking(row.sessionAlive, transcript.messages, transcript.workLog, now);
}

export function conversationPhase(input: {
  row: Row;
  transcript: Transcript;
  asks: boolean;
  /** A message did not reach the AI. */
  sendFailed: boolean;
  /** The server has said twice that the turn has ended. */
  ended: boolean;
  /** The last turn changed the thing. */
  changed: boolean;
  now: number;
}): ConversationPhase {
  if (input.asks) return 'question';
  if (input.sendFailed || hasFailed(input.row, input.transcript)) return 'failed';
  if (!input.ended || transcriptWorks(input.row, input.transcript, input.now)) return 'working';
  return input.changed ? 'ready' : 'answered';
}

export interface SimpleTurn {
  key: string;
  /** Null: the turn began without a person, for example after the conversation moved on to a new session. */
  said: string | null;
  at: string;
  /** Everything the AI said and did since then, in order. */
  parts: readonly (ChatMessage | WorkLogEntry)[];
  answer: ChatMessage | null;
}

export const isMessage = (part: ChatMessage | WorkLogEntry): part is ChatMessage => 'role' in part;

/** The text that "Try again" sends: the last message of the person with its files, without what a program put around it. */
export function textToSendAgain(messages: readonly ChatMessage[]): string | null {
  const text = messages.findLast((message) => isSaid(message) && userMessageText(message.text) !== '')?.text;
  if (text === undefined) return null;
  return text.includes('<overdeck-') ? userMessageText(text) : text;
}

/** One turn for each message of the person. A message that was sent again before an answer came stays one; an error of the provider is no answer. */
export function simpleTurns({ messages, workLog }: Transcript): SimpleTurn[] {
  const turns: (Omit<SimpleTurn, 'parts'> & { parts: (ChatMessage | WorkLogEntry)[] })[] = [];
  const begin = (message: ChatMessage, said: string | null) => {
    turns.push({ key: message.id, said, at: message.createdAt, parts: [], answer: null });
  };
  for (const message of messages) {
    const turn = turns.at(-1);
    if (isSaid(message)) {
      const said = userMessageText(message.text);
      if (said && !(turn && turn.answer === null && turn.said === said)) begin(message, said);
    } else if (message.role === 'assistant' && !message.apiError && message.text.trim()) {
      if (!turn) begin(message, null);
      turns.at(-1)!.answer = message;
      turns.at(-1)!.parts.push(message);
    }
  }
  for (const entry of workLog) {
    const at = timeOf(entry.createdAt);
    turns.findLast((turn) => !(timeOf(turn.at) > at))?.parts.push(entry);
  }
  for (const turn of turns) turn.parts.sort((a, b) => timeOf(a.createdAt) - timeOf(b.createdAt));
  return turns;
}

const nameOf = (path: string): string => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

function fileOf(entry: WorkLogEntry): string | null {
  const input = entry.toolInput ?? {};
  const path = input.file_path ?? input.path ?? input.filename;
  return typeof path === 'string' && path ? nameOf(path) : null;
}

const WRITES = /^(write|edit|multiedit|create|str_replace|apply_patch)/i;
const LOOKS = /^(read|view|open)/i;

/** Codex names the files that changed; Claude Code names a file in its call. */
const wroteFile = (entry: WorkLogEntry): boolean =>
  (entry.changedFiles?.length ?? 0) > 0 || (entry.tone === 'tool' && fileOf(entry) !== null && WRITES.test(entry.toolTitle ?? entry.label));

/** Whether this turn changed the thing. `changedAt`: when the newest file of the thing changed, null without a page. */
export function turnChanged(turn: SimpleTurn, isLast: boolean, changedAt: string | null): boolean {
  if (changedAt === null) return false;
  return turn.parts.some((part) => !isMessage(part) && wroteFile(part))
    || (isLast && timeOf(changedAt) >= timeOf(turn.at));
}

/** What "Show details" lists, in plain words (D-14). Without `answer` every sentence of the turn is in it. */
export function workSteps(turn: SimpleTurn, answer: ChatMessage | null): string[] {
  const steps: string[] = [];
  let others = 0;
  const closeOthers = () => {
    if (others > 0) steps.push(others === 1 ? 'Did a step' : `Did ${others} steps`);
    others = 0;
  };
  const add = (step: string) => {
    closeOthers();
    if (steps.at(-1) !== step) steps.push(step);
  };
  for (const part of turn.parts) {
    if (isMessage(part)) {
      if (part !== answer) add(part.text.trim());
      continue;
    }
    const file = fileOf(part);
    const tool = part.toolTitle ?? part.label;
    if (part.changedFiles?.length) part.changedFiles.forEach((path) => add(`Wrote ${nameOf(path)}`));
    else if (part.tone !== 'tool' && part.tone !== 'error') continue;
    else if (file && WRITES.test(tool)) add(`Wrote ${file}`);
    else if (file && LOOKS.test(tool)) add(`Looked at ${file}`);
    else others += 1;
  }
  closeOthers();
  return steps;
}
