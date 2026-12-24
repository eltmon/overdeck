/**
 * Messages in time order and the turn each time falls in (PAN-7159).
 *
 * The index is built once per `messages` array, so each date is parsed once, and is dropped with the
 * array. A parse result never changes its array in place: a transcript that grew gives a new one.
 */
import type { ConversationDiffParseResult } from './conversation-diffs.js';
import { conversationWork } from '../conversation-work.js';

type Messages = ConversationDiffParseResult['messages'];

interface TurnIndex {
  sorted: Messages;
  /** Times of the user messages, ascending. */
  userTimes: number[];
  /** Assistant ids of each turn in time order; entry 0 holds those before the first user message. */
  assistantIds: string[][];
}

const indexes = new WeakMap<Messages, TurnIndex>();

export function timeOf(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function turnIndex(messages: Messages): TurnIndex {
  const known = indexes.get(messages);
  if (known) return known;
  const index = conversationWork('buildTurnIndex', messages, () => buildTurnIndex(messages));
  indexes.set(messages, index);
  return index;
}

function buildTurnIndex(messages: Messages): TurnIndex {
  const timed = messages.map((message) => ({ message, time: timeOf(message.createdAt) }))
    .sort((a, b) => a.time - b.time);
  const index: TurnIndex = { sorted: timed.map(({ message }) => message), userTimes: [], assistantIds: [[]] };
  for (const { message, time } of timed) {
    if (message.role === 'user') {
      index.userTimes.push(time);
      index.assistantIds.push([]);
    } else if (message.role === 'assistant') {
      index.assistantIds[index.assistantIds.length - 1]!.push(message.id);
    }
  }
  return index;
}

/** The messages sorted by `createdAt`; equal times keep their order. Do not change the result. */
export function messagesInTimeOrder(messages: Messages): Readonly<Messages> {
  return turnIndex(messages).sorted;
}

/**
 * The turn containing `at` (A-D6): the assistant messages between the last
 * user message at or before `at` and the next user message. Returns the last
 * of those that is in `editTurnIds` (when given and present), else the last
 * of them, else `undefined`.
 */
export function turnIdAt(messages: Messages, at: string, editTurnIds?: ReadonlySet<string>): string | undefined {
  const { userTimes, assistantIds } = turnIndex(messages);
  const atMs = timeOf(at);
  // The number of user messages at or before `at` is also the position of its turn.
  let low = 0;
  let high = userTimes.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (userTimes[middle]! <= atMs) low = middle + 1;
    else high = middle;
  }
  const candidates = assistantIds[low]!;
  if (editTurnIds) {
    for (let i = candidates.length - 1; i >= 0; i--) {
      if (editTurnIds.has(candidates[i]!)) return candidates[i];
    }
  }
  return candidates[candidates.length - 1];
}
