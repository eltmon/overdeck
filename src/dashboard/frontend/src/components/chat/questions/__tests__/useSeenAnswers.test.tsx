/** PAN-7670 WI-6: which new answers are reported as seen, and when. */
import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuestionRow } from '@overdeck/contracts';
import { _resetReadReportsForTests, useViewedConversations } from '../../../../lib/conversationReadReports';
import { createVisibleRange, type VisibleRangeStore } from '../../messageBars/visibleRange';
import { QuestionsButton } from '../QuestionsButton';
import { QuestionsLayer } from '../QuestionsLayer';
import { answerAt, at, keyOf, message, MESSAGES, question, renderQuestions, ROWS } from './questionsFixture';

let visibleRange: VisibleRangeStore;
const rowRenders = vi.fn();
/** Stands for a row of the timeline. */
function Row() {
  rowRenders();
  return null;
}
const ui = () => <><QuestionsButton /><Row /><QuestionsLayer scrollRef={{ current: null }} revealCancelRef={{ current: null }} visibleRange={visibleRange} /></>;
const button = () => screen.getByRole('button', { name: /^My questions/ }).textContent;
const show = (first: number, last: number) => act(() => visibleRange.set({ first: keyOf(`x${first}`, first), last: keyOf(`x${last}`, last) }));
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const enter = () => act(() => useViewedConversations.getState().enter('conv-a'));
const leave = () => act(() => useViewedConversations.getState().leave('conv-a'));
const seen = (...answers: string[]) => ({ action: 'seen', answers });

beforeEach(() => {
  // Shortly after the newest answer, so no line about an absence shows.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date(at(13)) });
  _resetReadReportsForTests();
  visibleRange = createVisibleRange();
  rowRenders.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('an answer on screen', () => {
  it('for a second is reported once, and is no longer new', async () => {
    const { reports } = await renderQuestions(ui());
    enter();
    show(8, 20);
    await wait(900);
    expect(reports).toEqual([]);
    await wait(100);
    expect(reports).toEqual([seen('a12')]);
    expect(button()).toBe('My questions2 new, 1 waits for you');
    show(9, 20);
    show(40, 41);
    show(8, 20);
    await wait(5000);
    expect(reports).toHaveLength(1);
  });

  it('for 0.9 seconds is not reported, also not when it comes back', async () => {
    const { reports } = await renderQuestions(ui());
    enter();
    show(8, 20);
    await wait(900);
    show(40, 41);
    await wait(100);
    show(8, 20);
    await wait(900);
    show(40, 41);
    await wait(5000);
    expect(reports).toEqual([]);
  });

  it('while the window has no focus is not reported', async () => {
    const { reports } = await renderQuestions(ui());
    show(8, 20);
    await wait(5000);
    enter();
    await wait(900);
    leave();
    await wait(5000);
    enter();
    await wait(900);
    expect(reports).toEqual([]);
    await wait(100);
    expect(reports).toEqual([seen('a12')]);
  });

  it('counts with any part of it, and several go in one report', async () => {
    const { reports } = await renderQuestions(ui());
    enter();
    // The first row on screen is the one answer, the last row the other.
    act(() => visibleRange.set({ first: keyOf('a12', 12), last: keyOf('a31', 31) }));
    await wait(1000);
    // The parts of a message are seen together, but the later answer of a part is another message.
    expect(reports).toEqual([seen('a12', 'a31')]);
    expect(button()).toBe('My questions1 new, 1 waits for you');
    act(() => visibleRange.set({ first: keyOf('a44', 44), last: keyOf('a44', 44) }));
    await wait(1000);
    expect(reports).toEqual([seen('a12', 'a31'), seen('a44')]);
    expect(button()).toBe('My questions1 waits for you');
  });

  it('keeps its second when the questions are read again, and a slower read does not make it new', async () => {
    const { reports, server, update } = await renderQuestions(ui());
    enter();
    show(8, 20);
    await wait(600);
    server.answer = () => Response.json({ complete: true, tracksSeen: true, rows: [...ROWS, question(60, 'And now?')] });
    await update({ messages: [...MESSAGES, message('q60', 60, 'user')] });
    await wait(400);
    expect(reports).toEqual([seen('a12')]);
    await update({ messages: [...MESSAGES, message('q61', 61, 'user')] });
    expect(button()).toBe('My questions2 new, 1 waits for you');
  });
});

describe('the reports', () => {
  it('leave the marks when one fails, and try again after another second', async () => {
    const { reports, server } = await renderQuestions(ui());
    server.report = () => Response.json({ error: 'busy' }, { status: 503 });
    enter();
    show(8, 20);
    await wait(1000);
    expect(button()).toBe('My questions3 new, 1 waits for you');
    server.report = () => Response.json({ unread: false, markedUnread: false });
    show(9, 20);
    await wait(900);
    expect(reports).toHaveLength(1);
    await wait(100);
    expect(reports).toHaveLength(2);
    expect(button()).toBe('My questions2 new, 1 waits for you');
  });

  it('mark nothing in another conversation that was chosen meanwhile', async () => {
    const { reports, server, update } = await renderQuestions(ui());
    let taken!: (response: Response) => void;
    server.report = () => new Promise<Response>((resolve) => { taken = resolve; }) as unknown as Response;
    enter();
    show(8, 20);
    await wait(1000);
    expect(reports).toHaveLength(1);
    // A fork has the same message ids.
    await update({ name: 'conv-b' });
    expect(button()).toBe('My questions3 new, 1 waits for you');
    await act(async () => { taken(Response.json({ unread: false, markedUnread: false })); });
    await wait(0);
    expect(button()).toBe('My questions3 new, 1 waits for you');
  });

  it('stop where this browser may not report', async () => {
    const { reports, server } = await renderQuestions(ui());
    server.report = () => Response.json({ error: 'no' }, { status: 403 });
    enter();
    show(8, 20);
    await wait(1000);
    show(9, 20);
    await wait(5000);
    expect(reports).toHaveLength(1);
  });

  it('are none, and nothing renders, while the operator scrolls through 20,000 messages', async () => {
    const rows: QuestionRow[] = Array.from({ length: 4000 }, (_, i) => question(i * 5, `Question ${i}?`, { answer: answerAt(i * 5 + 1, 'Yes.') }));
    const { reports, asked } = await renderQuestions(ui(), { rows });
    enter();
    await wait(0);
    asked();
    rowRenders.mockClear();
    for (let first = 0; first < 20_000; first += 40) show(first, first + 10);
    await wait(5000);
    expect(rowRenders).not.toHaveBeenCalled();
    expect(asked()).toEqual([]);
    expect(reports).toEqual([]);
  });
});
