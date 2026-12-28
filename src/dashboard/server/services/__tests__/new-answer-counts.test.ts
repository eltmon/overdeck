/** PAN-7670 WI-4: the count of new answers on a conversation row, which the list never waits for. */
import type { ConversationQuestions, QuestionRow } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { readConversationQuestions, baseline } = vi.hoisted(() => ({
  readConversationQuestions: vi.fn(),
  baseline: { value: null as number | null },
}));
vi.mock('../conversation/questions.js', () => ({ readConversationQuestions }));
vi.mock('../../../../lib/overdeck/conversation-seen-answers.js', () => ({ answersBaseline: () => baseline.value }));
vi.mock('../../../../lib/overdeck/conversations.js', () => ({
  getConversationByName: (name: string) => ({ name, origin: 'local', archivedAt: null, laneKey: name === 'lane' ? 'ui' : null, criticOfConversationId: null }),
}));

const { _resetNewAnswerCountsForTests, clearNewAnswers, recountNewAnswers, stampNewAnswerCounts } = await import('../new-answer-counts.js');

const NOW = Date.UTC(2026, 11, 27, 12);
const HOUR = 3_600_000;
const row = (name: string, activityMs = NOW - HOUR, extra: object = {}) => ({ name, origin: 'local', harness: 'claude-code', lastActivityAt: new Date(activityMs).toISOString(), ...extra });
const questions = (fresh: number, complete = true): ConversationQuestions => ({
  complete, tracksSeen: true,
  rows: Array.from({ length: fresh + 1 }, (_, index) => ({ id: `u${index}`, isNew: index < fresh }) as QuestionRow),
});
const countOf = (value: ReturnType<typeof row>) => stampNewAnswerCounts([value])[0]!.newAnswerCount;
const settle = () => vi.advanceTimersByTimeAsync(0);
const asked = () => readConversationQuestions.mock.calls.map(([conv]) => (conv as { name: string }).name);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  _resetNewAnswerCountsForTests();
  readConversationQuestions.mockReset().mockResolvedValue(questions(1));
  baseline.value = NOW - 30 * 24 * HOUR;
});
afterEach(() => { vi.useRealTimers(); });

describe('stampNewAnswerCounts', () => {
  it('answers at once, and has the count in the next list', async () => {
    expect(countOf(row('a'))).toBeUndefined();
    await settle();
    expect(countOf(row('a'))).toBe(1);
    expect(asked()).toEqual(['a']);
  });

  it('answers with the last known count while a count never finishes', async () => {
    countOf(row('a'));
    await settle();
    readConversationQuestions.mockReturnValue(new Promise(() => {}));
    vi.setSystemTime(NOW + HOUR);
    for (let poll = 0; poll < 3; poll += 1) {
      expect(countOf(row('a', NOW + HOUR / 2))).toBe(1);
      await settle();
    }
    expect(asked()).toEqual(['a', 'a']);
  });

  it('counts again after activity, not before', async () => {
    countOf(row('a'));
    await settle();
    countOf(row('a'));
    await settle();
    expect(asked()).toHaveLength(1);
    readConversationQuestions.mockResolvedValue(questions(3));
    countOf(row('a', NOW + 1));
    await settle();
    expect(countOf(row('a', NOW + 1))).toBe(3);
  });

  it('reads on until a first index is complete', async () => {
    readConversationQuestions.mockResolvedValueOnce(questions(0, false)).mockResolvedValueOnce(questions(0, false)).mockResolvedValue(questions(2));
    countOf(row('a'));
    await settle();
    expect(countOf(row('a'))).toBe(2);
    expect(asked()).toHaveLength(3);
  });

  it.each([
    ['a row of another machine', row('x', NOW - HOUR, { origin: 'linked' })],
    ['a vault copy', row('x', NOW - HOUR, { origin: 'vault' })],
    ['a row without activity for 7 days', row('x', NOW - 8 * 24 * HOUR)],
    ['a row without activity since the baseline', row('x', NOW - 6 * 24 * HOUR)],
    ['a row that never had activity', { ...row('x'), lastActivityAt: null }],
    ['a Codex conversation at work', row('x', NOW - HOUR, { harness: 'codex', isWorking: true })],
  ])('does not count %s', async (_name, value) => {
    baseline.value = NOW - 5 * 24 * HOUR;
    stampNewAnswerCounts([value]);
    await settle();
    expect(asked()).toEqual([]);
    expect(stampNewAnswerCounts([value])[0]).toBe(value);
  });

  it('counts nothing without a baseline, and none for a lane', async () => {
    expect(countOf(row('lane'))).toBeUndefined();
    await settle();
    expect(countOf(row('lane'))).toBe(0);
    baseline.value = null;
    countOf(row('a'));
    await settle();
    expect(asked()).toEqual([]);
  });

  it('reads two conversations at a time, and 50 in a round', async () => {
    const waiting: Array<() => void> = [];
    readConversationQuestions.mockImplementation(() => new Promise((resolve) => { waiting.push(() => resolve(questions(1))); }));
    const rows = Array.from({ length: 60 }, (_, index) => row(`c${index}`));
    stampNewAnswerCounts(rows);
    await settle();
    expect(waiting).toHaveLength(2);
    for (let done = 0; done < waiting.length; done += 1) {
      waiting[done]!();
      stampNewAnswerCounts(rows.slice(0, 50));
      await settle();
    }
    expect(asked()).toEqual(rows.slice(0, 50).map((value) => value.name));
  });

  it('keeps the count of a conversation that could not be read, and goes on', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    readConversationQuestions.mockRejectedValueOnce(new Error('no file'));
    stampNewAnswerCounts([row('a'), row('b')]);
    await settle();
    expect(stampNewAnswerCounts([row('a'), row('b')]).map((value) => value.newAnswerCount)).toEqual([undefined, 1]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe('a count that failed', () => {
  it('is read again after a minute, and says the last known number until then', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const active = row('a', NOW + 1);
    countOf(row('a'));
    await settle();
    readConversationQuestions.mockRejectedValueOnce(new Error('worker is busy')).mockResolvedValue(questions(3));
    countOf(active);
    await settle();
    vi.setSystemTime(NOW + 59_000);
    expect(countOf(active)).toBe(1);
    await settle();
    expect(asked()).toHaveLength(2);
    vi.setSystemTime(NOW + 61_000);
    countOf(active);
    await settle();
    expect(countOf(active)).toBe(3);
    await settle();
    expect(asked()).toHaveLength(3);
    warn.mockRestore();
  });
});

describe('a report of seen answers', () => {
  it('counts the conversation again, also when a count is running', async () => {
    let finish!: (value: ConversationQuestions) => void;
    readConversationQuestions.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockResolvedValue(questions(1));
    countOf(row('a'));
    await settle();
    void recountNewAnswers('a');
    finish(questions(2));
    await settle();
    expect(countOf(row('a'))).toBe(1);
    expect(asked()).toHaveLength(2);
  });

  it('for all, says 0 at once, and an older count that was running does not come back', async () => {
    let finish!: (value: ConversationQuestions) => void;
    readConversationQuestions.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockResolvedValue(questions(0));
    countOf(row('a'));
    await settle();
    clearNewAnswers('a');
    expect(countOf(row('a'))).toBe(0);
    finish(questions(2));
    await settle();
    expect(countOf(row('a'))).toBe(0);
  });
});
