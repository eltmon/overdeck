/** PAN-7670 WI-6: the line after an absence. */
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuestionRow } from '@overdeck/contracts';
import { _resetReadReportsForTests, useViewedConversations } from '../../../../lib/conversationReadReports';
import { createVisibleRange, type VisibleRangeStore } from '../../messageBars/visibleRange';
import { useConversationQuestions } from '../ConversationQuestions';
import { QuestionsButton } from '../QuestionsButton';
import { QuestionsLayer } from '../QuestionsLayer';
import { answerAt, at, keyOf, message, MESSAGES, question, renderQuestions, ROWS } from './questionsFixture';

let visibleRange: VisibleRangeStore;
/** The jump of the list, without a timeline that answers it. */
function Jump() {
  const questions = useConversationQuestions();
  return <button type="button" onClick={() => questions?.jumpTo(questions.rows[0]!, 'answer')}>jump</button>;
}
const ui = () => <><QuestionsButton /><Jump /><QuestionsLayer scrollRef={{ current: null }} revealCancelRef={{ current: null }} visibleRange={visibleRange} /></>;

// What the operator acted on is remembered for each conversation, so each test has its own.
let name = '';
let count = 0;
const line = () => screen.queryByText(/^While you were away/)?.textContent ?? null;
const click = (label: string | RegExp) => { fireEvent.click(screen.getByRole('button', { name: label })); };
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const leave = () => act(() => useViewedConversations.getState().leave(name));
const enter = async () => {
  act(() => useViewedConversations.getState().enter(name));
  await wait(0);
};
const open = (rows: readonly QuestionRow[] = ROWS) => renderQuestions(ui(), { name, rows });
const fresh = (minute: number): QuestionRow => question(minute - 1, `Question ${minute}?`, { answer: answerAt(minute, 'Yes.'), isNew: true });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date(at(120)) });
  _resetReadReportsForTests();
  visibleRange = createVisibleRange();
  count += 1;
  name = `conv-${count}`;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the line', () => {
  it('says what is new and what waits when the conversation comes into view', async () => {
    await open();
    expect(line()).toBeNull();
    await enter();
    expect(line()).toBe('While you were away: 3 new answers, and 1 question waits for you.');
  });

  it.each([
    ['is there after 10 minutes', 110, 'While you were away: 1 new answer.'],
    ['is not there after 9 minutes', 111, null],
  ])('%s', async (_name, minute, text) => {
    await open([fresh(minute)]);
    await enter();
    expect(line()).toBe(text);
  });

  it('counts by the oldest new answer, and does not come for what only waits', async () => {
    await open([fresh(20), fresh(119)]);
    await enter();
    expect(line()).toBe('While you were away: 2 new answers.');
    name += '-b';
    await open([{ ...ROWS[0]! }]);
    await enter();
    expect(screen.queryAllByText(/^While you were away/)).toHaveLength(1);
  });

  it('waits for the read that coming back starts', async () => {
    const { server, update } = await open([]);
    let answer!: (response: Response) => void;
    server.answer = () => new Promise<Response>((resolve) => { answer = resolve; }) as unknown as Response;
    await update({ name, messages: [...MESSAGES, message('q60', 60, 'user')] });
    await enter();
    await wait(3000);
    expect(line()).toBeNull();
    await act(async () => { answer(Response.json({ complete: true, tracksSeen: true, rows: ROWS })); });
    await wait(0);
    expect(line()).toMatch(/3 new answers/);
  });

  it('counts an answer that is on screen during a slow read, which is not reported before', async () => {
    const { server, update, reports } = await open();
    let answer!: (response: Response) => void;
    server.answer = () => new Promise<Response>((resolve) => { answer = resolve; }) as unknown as Response;
    await update({ name, messages: [...MESSAGES, message('q60', 60, 'user')] });
    act(() => visibleRange.set({ first: keyOf('x', 8), last: keyOf('x', 20) }));
    await enter();
    await wait(3000);
    expect(reports).toEqual([]);
    await act(async () => { answer(Response.json({ complete: true, tracksSeen: true, rows: ROWS })); });
    await wait(1000);
    expect(line()).toMatch(/3 new answers/);
    expect(reports).toEqual([{ action: 'seen', answers: ['a12'] }]);
  });

  it('keeps its counts while answers are seen, and does not come while the operator reads', async () => {
    const { server, update } = await open([]);
    await enter();
    server.answer = () => Response.json({ complete: true, tracksSeen: true, rows: ROWS });
    await update({ name, messages: [...MESSAGES, message('q60', 60, 'user')] });
    await wait(60_000);
    expect(line()).toBeNull();
    leave();
    await enter();
    act(() => visibleRange.set({ first: keyOf('x', 8), last: keyOf('x', 20) }));
    await wait(1000);
    expect(screen.getByRole('button', { name: /^My questions/ })).toHaveTextContent('2 new');
    expect(line()).toMatch(/3 new answers/);
  });
});

describe('what the operator does with it', () => {
  it('Show them opens New with the answers of that moment, also the one seen meanwhile', async () => {
    await open();
    await enter();
    act(() => visibleRange.set({ first: keyOf('x', 8), last: keyOf('x', 20) }));
    await wait(1000);
    click('Show them');
    expect(line()).toBeNull();
    const list = within(screen.getByRole('dialog', { name: 'My questions' }));
    expect(list.getByRole('button', { name: 'New 2' })).toHaveAttribute('aria-pressed', 'true');
    expect(list.getAllByTestId('question-row')).toHaveLength(3);
    expect(list.getByText('Is the network fine?')).toBeInTheDocument();
  });

  it('Dismiss hides it and leaves the marks, and the same answers bring no second line', async () => {
    const { server, update, reports } = await open();
    await enter();
    click('Dismiss');
    expect(line()).toBeNull();
    expect(screen.getByRole('button', { name: /^My questions/ })).toHaveTextContent('3 new, 1 waits for you');
    expect(reports).toEqual([]);
    leave();
    await enter();
    expect(line()).toBeNull();
    // A newer one that was missed too.
    server.answer = () => Response.json({ complete: true, tracksSeen: true, rows: [...ROWS, fresh(100)] });
    leave();
    await update({ name, messages: [...MESSAGES, message('q60', 60, 'user')] });
    await enter();
    expect(line()).toMatch(/4 new answers/);
  });

  it('a jump replaces it for good', async () => {
    await open();
    await enter();
    click('jump');
    expect(line()).toBeNull();
    leave();
    await enter();
    expect(line()).toBeNull();
  });
});
