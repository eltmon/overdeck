/**
 * Which marks a conversation has, how neighbours share a bar, which bars are on
 * screen, and what "previous" and "next" mean (PAN-7204). Pure.
 */
import {
  compareTimelineKeys,
  isSyntheticUserRow,
  timelineKeyOfMessage,
  userMessagePreview,
  type OutlineRow,
  type TimelineKey,
} from '@overdeck/contracts';
import type { ChatMessage, CompactBoundary } from '../chat-types';

/**
 * `bookmark` is a bookmark on a row that has no mark of its own, such as an answer. `question` is a report of the
 * agent that asks the operator something (PAN-7734).
 */
export type MarkKind = 'typed' | 'agent' | 'handoff' | 'compaction' | 'bookmark' | 'question';

/** What the answer to a message has for the operator (PAN-7670). */
export type AnswerState = 'new' | 'waits';

export interface Mark {
  messageId: string;
  key: TimelineKey;
  kind: MarkKind;
  preview: string;
  senderName?: string;
  bookmark?: { label: string };
  answer?: AnswerState;
  /** The next row of the user side, of any kind; null for the last turn and for a compaction. */
  turnEnd: TimelineKey | null;
}

export interface BarGroup {
  marks: readonly Mark[];
  /** The mark the bar looks like and jumps to. */
  target: Mark;
  /** Any mark of the group has a bookmark. */
  hasBookmark: boolean;
}

export interface VisibleRange {
  first: TimelineKey;
  last: TimelineKey;
}

interface BookmarkInput {
  messageId: string;
  label: string;
  messageCreatedAt: string | null;
}

/** A report that waits for the operator, at its own place. */
export interface AskMark {
  messageId: string;
  at: string;
  position: number;
  question: string;
}

/** A row before system rows are left out: they still end the turn before them. */
interface Row extends Omit<Mark, 'kind' | 'turnEnd'> {
  kind: MarkKind | 'system';
}

/** A message object never changes, and a long conversation is marked again after each new row. */
const previews = new WeakMap<ChatMessage, string>();

function previewOf(message: ChatMessage): string {
  let preview = previews.get(message);
  if (preview === undefined) {
    preview = userMessagePreview(message.text);
    previews.set(message, preview);
  }
  return preview;
}

/** A row the browser holds itself: it is not in the transcript, so nothing can jump to it later. */
const isLocalRow = (message: ChatMessage): boolean =>
  message.id.startsWith('optimistic-') || message.deliveryState !== undefined || message.commandResult !== undefined;

const compactionKey = (id: string, at: string): TimelineKey => [at, 0, 0, id];

export function buildMarks({ outline, messages, compactBoundaries, bookmarks, answers, asks }: {
  outline: readonly OutlineRow[];
  messages: readonly ChatMessage[];
  compactBoundaries: readonly CompactBoundary[];
  bookmarks: readonly BookmarkInput[];
  /** By the id of the message that asked. */
  answers: ReadonlyMap<string, AnswerState>;
  asks: readonly AskMark[];
}): Mark[] {
  const rows = new Map<string, Row>();
  for (const { messageId, at, position, kind, preview, senderName } of outline) {
    if (at === null) continue;
    rows.set(messageId, {
      messageId,
      key: kind === 'compaction' ? compactionKey(messageId, at) : [at, position, 0, messageId],
      kind: kind === 'injected' ? 'system' : kind,
      preview,
      ...(senderName ? { senderName } : {}),
    });
  }
  const bookmarkIds = new Set(bookmarks.map((bookmark) => bookmark.messageId));
  const bookmarked = new Map<string, ChatMessage>();
  for (const message of messages) {
    if (isLocalRow(message)) continue;
    if (bookmarkIds.has(message.id)) bookmarked.set(message.id, message);
    if (message.role !== 'user' || rows.has(message.id)) continue;
    rows.set(message.id, {
      messageId: message.id,
      key: timelineKeyOfMessage(message),
      kind: message.kind ?? (isSyntheticUserRow(message) ? 'system' : 'typed'),
      preview: previewOf(message),
      ...(message.senderName ? { senderName: message.senderName } : {}),
    });
  }
  for (const { id, timestamp } of compactBoundaries) {
    if (!rows.has(id)) rows.set(id, { messageId: id, key: compactionKey(id, timestamp), kind: 'compaction', preview: '' });
  }
  for (const { messageId, at, position, question } of asks) {
    rows.set(messageId, { messageId, key: [at, position, 0, messageId], kind: 'question', preview: question, answer: 'waits' });
  }

  const extra: Row[] = [];
  for (const { messageId, label, messageCreatedAt } of bookmarks) {
    const bookmark = { label };
    const row = rows.get(messageId);
    if (row && row.kind !== 'system') {
      row.bookmark = bookmark;
      continue;
    }
    const message = bookmarked.get(messageId);
    const key: TimelineKey | null = row?.key
      ?? (message ? timelineKeyOfMessage(message) : messageCreatedAt === null ? null : [messageCreatedAt, 0, 0, messageId]);
    if (key) extra.push({ messageId, key, kind: 'bookmark', preview: row?.preview ?? (message ? previewOf(message) : ''), bookmark });
  }

  const ordered = [...rows.values(), ...extra].sort((a, b) => compareTimelineKeys(a.key, b.key));
  const marks: Mark[] = [];
  let turnEnd: TimelineKey | null = null;
  for (let i = ordered.length - 1; i >= 0; i--) {
    const { kind, ...row } = ordered[i]!;
    const answer = answers.get(row.messageId);
    if (kind !== 'system') marks.push({ ...row, kind, ...(answer ? { answer } : {}), turnEnd: kind === 'compaction' ? null : turnEnd });
    if (kind !== 'compaction' && kind !== 'bookmark' && kind !== 'question') turnEnd = row.key;
  }
  return marks.reverse();
}

function groupOf(marks: readonly Mark[]): BarGroup {
  const bookmarked = marks.find((mark) => mark.bookmark);
  return {
    marks,
    // What waits for the operator comes first, then what is new. A typed message is never hidden behind a neighbour.
    target: marks.find((mark) => mark.answer === 'waits') ?? marks.find((mark) => mark.answer) ?? marks.find((mark) => mark.kind === 'typed') ?? bookmarked ?? marks.find((mark) => mark.kind === 'agent') ?? marks[0]!,
    hasBookmark: bookmarked !== undefined,
  };
}

/** One bar for each mark while they fit; otherwise neighbours share `capacity` bars evenly. */
export function groupMarks(marks: readonly Mark[], capacity: number): BarGroup[] {
  if (marks.length <= capacity) return marks.map((mark) => groupOf([mark]));
  const groups: Mark[][] = Array.from({ length: Math.max(1, capacity) }, () => []);
  marks.forEach((mark, i) => groups[Math.floor((i * groups.length) / marks.length)]!.push(mark));
  return groups.map(groupOf);
}

/** How many of `items`, which are in order, have a key that `holds`. */
function countWhile<T>(items: readonly T[], holds: (item: T) => boolean): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (holds(items[middle]!)) low = middle + 1;
    else high = middle;
  }
  return low;
}

const isBefore = (a: TimelineKey, b: TimelineKey) => compareTimelineKeys(a, b) < 0;

/**
 * The bars on screen, as indexes; `to < from` when there are none. A mark covers
 * the stretch from its own row to the next mark, so the bar of the turn that is
 * being read stays on when its message is above the screen.
 */
export function barsInRange(groups: readonly BarGroup[], range: VisibleRange | null): { from: number; to: number } {
  if (!range) return { from: 0, to: -1 };
  const startsByEndOf = (limit: TimelineKey) => countWhile(groups, (group) => !isBefore(limit, group.marks[0]!.key));
  return { from: Math.max(0, startsByEndOf(range.first) - 1), to: startsByEndOf(range.last) - 1 };
}

/**
 * The mark "previous" or "next" goes to; null at either end. It steps over the
 * typed marks when there are any, otherwise over all marks. It starts from the
 * mark of the last jump while that is on screen, otherwise from the top of the
 * screen. When the current message starts above the screen, "previous" is its start.
 */
export function neighbourMark(
  marks: readonly Mark[],
  { range, currentId }: { range: VisibleRange | null; currentId: string | null },
  direction: 'previous' | 'next',
): Mark | null {
  const typed = marks.filter((mark) => mark.kind === 'typed');
  const steps = typed.length > 0 ? typed : marks;

  const at = currentId === null ? -1 : marks.findIndex((mark) => mark.messageId === currentId);
  const current = marks[at];
  const next = marks[at + 1];
  const onScreen = current && (!range
    || (!isBefore(range.last, current.key) && (!next || isBefore(range.first, next.key))));
  let from = onScreen ? current.key : range?.first;
  if (!from) return direction === 'previous' ? steps[steps.length - 1] ?? null : null;

  if (direction === 'next') return steps[countWhile(steps, (mark) => !isBefore(from!, mark.key))] ?? null;
  if (range && isBefore(from, range.first)) from = range.first;
  return steps[countWhile(steps, (mark) => isBefore(mark.key, from!)) - 1] ?? null;
}
