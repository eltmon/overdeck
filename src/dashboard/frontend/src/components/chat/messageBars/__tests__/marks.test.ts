import { describe, expect, it } from 'vitest';
import type { OutlineRow, TimelineKey } from '@overdeck/contracts';
import type { ChatMessage } from '../../chat-types';
import { barsInRange, buildMarks, groupMarks, neighbourMark, type Mark, type MarkKind } from '../marks';

const at = (i: number) => new Date(Date.UTC(2026, 11, 24) + i * 1000).toISOString();
const user = (i: number, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id: `m${i}`, role: 'user', text: `message ${i}`, createdAt: at(i), sequence: i, kind: 'typed', ...extra });
const answer = (i: number): ChatMessage => ({ id: `m${i}`, role: 'assistant', text: `answer ${i}`, createdAt: at(i), sequence: i });
const row = (i: number, kind: OutlineRow['kind'] = 'typed', extra: Partial<OutlineRow> = {}): OutlineRow =>
  ({ position: i, messageId: `m${i}`, at: at(i), kind, preview: `outline ${i}`, ...extra });
const mark = (i: number, kind: MarkKind = 'typed', extra: Partial<Mark> = {}): Mark =>
  ({ messageId: `m${i}`, key: keyAt(i), kind, preview: `message ${i}`, turnEnd: null, ...extra });
const keyAt = (i: number): TimelineKey => [at(i), i, 0, `m${i}`];
const range = (first: number, last: number) => ({ first: keyAt(first), last: keyAt(last) });
const build = (input: Partial<Parameters<typeof buildMarks>[0]>) =>
  buildMarks({ outline: [], messages: [], compactBoundaries: [], bookmarks: [], answers: new Map(), asks: [], ...input });
const ids = (marks: readonly Mark[]) => marks.map((m) => m.messageId);

describe('buildMarks', () => {
  it('marks typed, agent and handoff messages and compactions, but no system message', () => {
    const marks = build({
      messages: [user(1, { kind: 'handoff' }), answer(2), user(3), user(4, { kind: 'agent', senderName: 'Review' }), user(5, { kind: 'system' })],
      compactBoundaries: [{ id: 'c1', timestamp: at(6) }],
    });
    expect(marks.map((m) => [m.messageId, m.kind, m.senderName])).toEqual([
      ['m1', 'handoff', undefined], ['m3', 'typed', undefined], ['m4', 'agent', 'Review'], ['c1', 'compaction', undefined],
    ]);
  });

  it('ends a turn at the next user row, a system row included', () => {
    const marks = build({ messages: [user(1), user(2, { kind: 'system' }), user(3)] });
    expect(marks.map((m) => m.turnEnd)).toEqual([keyAt(2), null]);
  });

  it('joins outline rows and loaded messages by id, and the outline decides the kind', () => {
    const marks = build({
      outline: [row(1), row(2, 'agent', { senderName: 'Lead' }), row(3, 'injected'), { ...row(4, 'compaction'), messageId: 'c1' }],
      messages: [user(2), user(3), user(5)],
      compactBoundaries: [{ id: 'c1', timestamp: at(4) }],
    });
    expect(marks.map((m) => [m.messageId, m.kind])).toEqual([['m1', 'typed'], ['m2', 'agent'], ['c1', 'compaction'], ['m5', 'typed']]);
    expect(marks[1]).toMatchObject({ senderName: 'Lead', preview: 'outline 2' });
  });

  it('judges a message of an older server by its text', () => {
    const marks = build({ messages: [
      user(1, { kind: undefined }),
      user(2, { kind: undefined, text: '<command-name>/clear</command-name>' }),
    ] });
    expect(marks.map((m) => [m.messageId, m.kind])).toEqual([['m1', 'typed']]);
  });

  it('leaves out rows that only the browser holds', () => {
    expect(build({ messages: [
      user(1, { id: 'optimistic-1' }),
      user(2, { deliveryState: 'pending' }),
      user(3, { commandResult: {} as ChatMessage['commandResult'] }),
    ] })).toEqual([]);
  });

  it('puts a bookmark on a typed message, on an answer and on a message that is not loaded', () => {
    const marks = build({
      messages: [user(5), answer(6), user(7)],
      bookmarks: [
        { messageId: 'm5', label: 'Start', messageCreatedAt: at(5) },
        { messageId: 'm6', label: 'Answer', messageCreatedAt: at(6) },
        { messageId: 'old', label: 'Earlier', messageCreatedAt: at(1) },
        { messageId: 'lost', label: 'No place', messageCreatedAt: null },
      ],
    });
    expect(marks.map((m) => [m.messageId, m.kind, m.bookmark?.label])).toEqual([
      ['old', 'bookmark', 'Earlier'], ['m5', 'typed', 'Start'], ['m6', 'bookmark', 'Answer'], ['m7', 'typed', undefined],
    ]);
    expect(marks[2]).toMatchObject({ preview: 'answer 6', turnEnd: keyAt(7) });
  });

  it('shows a bookmark on a system message as a bookmark', () => {
    const marks = build({ messages: [user(1, { kind: 'system' })], bookmarks: [{ messageId: 'm1', label: 'Timer', messageCreatedAt: null }] });
    expect(marks.map((m) => [m.messageId, m.kind])).toEqual([['m1', 'bookmark']]);
  });
});

describe('answers (PAN-7670)', () => {
  const bookmark = { label: 'B' };
  const group = (...marks: Mark[]) => groupMarks(marks, 1)[0]!.target.messageId;

  it('marks the message that asked, not its answer', () => {
    const marks = build({ messages: [user(1), answer(2), user(3), user(4)], answers: new Map([['m1', 'new'], ['m4', 'waits']]) });
    expect(marks.map((m) => [m.messageId, m.answer])).toEqual([['m1', 'new'], ['m3', undefined], ['m4', 'waits']]);
  });

  it('puts a report that waits at its own place, and it ends no turn', () => {
    const asks = [{ messageId: 'm3', at: at(3), position: 3, question: 'Shall I?' }];
    const marks = build({ messages: [user(1), answer(2), answer(3), user(4)], asks });
    expect(marks.map((m) => [m.messageId, m.kind, m.answer, m.preview])).toEqual([
      ['m1', 'typed', undefined, 'message 1'], ['m3', 'question', 'waits', 'Shall I?'], ['m4', 'typed', undefined, 'message 4'],
    ]);
    expect(marks[0]!.turnEnd).toEqual(keyAt(4));
    const marked = build({ messages: [user(1), answer(3)], asks, bookmarks: [{ messageId: 'm3', label: 'Read this', messageCreatedAt: at(3) }] });
    expect(marked.at(-1)).toMatchObject({ kind: 'question', answer: 'waits', bookmark: { label: 'Read this' } });
    expect(marked).toHaveLength(2);
  });

  it('on a shared bar what waits wins over what is new, and both over a bookmark', () => {
    const waits = mark(3, 'typed', { answer: 'waits' });
    const fresh = mark(2, 'typed', { answer: 'new' });
    const marked = mark(1, 'typed', { bookmark });
    expect(group(marked, fresh, waits)).toBe('m3');
    expect(group(marked, fresh)).toBe('m2');
    expect(group(waits, marked)).toBe('m3');
    expect(group(mark(0), marked)).toBe('m0');
  });
});

describe('groupMarks', () => {
  it('gives each mark its own bar while they fit', () => {
    expect(groupMarks([mark(1), mark(2)], 2).map((g) => ids(g.marks))).toEqual([['m1'], ['m2']]);
  });

  it('puts 10,000 marks into 80 bars, each mark in exactly one', () => {
    const marks = Array.from({ length: 10_000 }, (_, i) => mark(i, 'agent'));
    const groups = groupMarks(marks, 80);
    expect(groups).toHaveLength(80);
    expect(ids(groups.flatMap((g) => g.marks))).toEqual(ids(marks));
    expect(new Set(groups.map((g) => g.marks.length))).toEqual(new Set([125]));
  });

  it.each([0, 37, 100])('lets a typed mark at %i among 100 agent marks decide look and target', (place) => {
    const marks = Array.from({ length: 101 }, (_, i) => mark(i, i === place ? 'typed' : 'agent'));
    const [group] = groupMarks(marks, 1);
    expect(group!.target).toBe(marks[place]);
  });

  it('prefers typed, then a bookmark, then an agent, then the first mark', () => {
    const bookmark = { label: 'B' };
    const target = (...marks: Mark[]) => groupMarks(marks, 1)[0]!;
    expect(target(mark(1, 'bookmark', { bookmark }), mark(2, 'typed'))).toMatchObject({ target: { messageId: 'm2' }, hasBookmark: true });
    expect(target(mark(1, 'agent'), mark(2, 'bookmark', { bookmark }))).toMatchObject({ target: { messageId: 'm2' }, hasBookmark: true });
    expect(target(mark(1, 'compaction'), mark(2, 'agent'))).toMatchObject({ target: { messageId: 'm2' }, hasBookmark: false });
    expect(target(mark(1, 'handoff'), mark(2, 'compaction')).target.messageId).toBe('m1');
  });
});

describe('barsInRange', () => {
  const groups = groupMarks([mark(10), mark(20), mark(30)], 10);

  it.each<[string, number, number, { from: number; to: number }]>([
    ['between two marks: the one above', 12, 18, { from: 0, to: 0 }],
    ['over a mark: it and the one above', 15, 25, { from: 0, to: 1 }],
    ['starting on a mark', 20, 25, { from: 1, to: 1 }],
    ['ending on a mark', 12, 20, { from: 0, to: 1 }],
    ['after the last mark', 40, 50, { from: 2, to: 2 }],
    ['before the first mark', 1, 5, { from: 0, to: -1 }],
    ['everything', 1, 50, { from: 0, to: 2 }],
  ])('%s', (_name, first, last, expected) => {
    expect(barsInRange(groups, range(first, last))).toEqual(expected);
  });

  it('has none before the range is known', () => {
    expect(barsInRange(groups, null)).toEqual({ from: 0, to: -1 });
  });

  it('finds the group whose later mark is being read', () => {
    const shared = groupMarks([mark(10), mark(20), mark(30), mark(40)], 2);
    expect(barsInRange(shared, range(22, 25))).toEqual({ from: 0, to: 0 });
  });
});

describe('neighbourMark', () => {
  const marks = [mark(10), mark(15, 'agent'), mark(20), mark(25, 'agent'), mark(30)];
  const step = (list: Mark[], direction: 'previous' | 'next', first: number, last: number, currentId: string | null = null) =>
    neighbourMark(list, { range: range(first, last), currentId }, direction)?.messageId ?? null;

  it('steps over typed marks only when there are any', () => {
    expect(step(marks, 'next', 11, 14)).toBe('m20');
    expect(step(marks, 'previous', 20, 24)).toBe('m10');
  });

  it('steps over every mark when none is typed', () => {
    const agents = [mark(10, 'agent'), mark(15, 'compaction'), mark(20, 'agent')];
    expect(step(agents, 'next', 10, 12)).toBe('m15');
    expect(step(agents, 'previous', 20, 22)).toBe('m15');
  });

  it('goes to the start of the current message first when that is above the screen', () => {
    expect(step(marks, 'previous', 22, 24)).toBe('m20');
  });

  it('continues from the last jump while it is on screen', () => {
    expect(step(marks, 'next', 18, 40, 'm20')).toBe('m30');
    expect(step(marks, 'previous', 5, 40, 'm20')).toBe('m10');
    expect(step(marks, 'next', 1, 40, 'm30')).toBeNull();
  });

  it('forgets the last jump when it is off screen', () => {
    expect(step(marks, 'next', 11, 14, 'm30')).toBe('m20');
  });

  it('answers null at both ends', () => {
    expect(step(marks, 'previous', 10, 14)).toBeNull();
    expect(step(marks, 'next', 30, 40)).toBeNull();
    expect(neighbourMark([], { range: null, currentId: null }, 'previous')).toBeNull();
  });
});
