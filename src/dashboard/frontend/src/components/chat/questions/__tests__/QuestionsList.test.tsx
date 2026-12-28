/** PAN-7670 WI-5: what the list shows, and how it closes. */
import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatTimestamp } from '../../messagesTimeline/helpers';
import { createVisibleRange } from '../../messageBars/visibleRange';
import { useQuestionsJump } from '../ConversationQuestions';
import { QuestionsButton } from '../QuestionsButton';
import { QuestionsLayer } from '../QuestionsLayer';
import { answerAt, at, question, renderQuestions, ROWS } from './questionsFixture';

const visibleRange = createVisibleRange();
const ui = <><QuestionsButton /><QuestionsLayer scrollRef={{ current: null }} visibleRange={visibleRange} /></>;
const button = () => screen.getByRole('button', { name: /^My questions/ });
const list = () => screen.queryByRole('dialog', { name: 'My questions' });
const filter = (name: RegExp) => within(list()!).getByRole('button', { name });
const texts = () => screen.queryAllByTestId('question-row').map((row) => row.textContent);
const clock = (minute: number) => formatTimestamp(at(minute));

async function openList(options: Parameters<typeof renderQuestions>[1] = {}) {
  const view = await renderQuestions(ui, options);
  fireEvent.click(button());
  return view;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('the list', () => {
  it('has the newest message first, with time, answer, notes and what waits', async () => {
    await openList();
    expect(texts()).toEqual([
      `Are you there?${clock(50)}No answer yet`,
      'New. GarageThe garage is green.',
      `New. RoofI look at the prices.I will tell you the exact number.Not sure this was one of your questionsProbably answered at ${clock(44)}`,
      `New. Is the network fine?${clock(10)}Yes, it is fine.Answered together with other messages`,
      `Why is the disk slow?${clock(1)}The disk is almost full.Waits for you: Shall I clean it up?`,
    ]);
    // The parts stand below their message.
    expect(within(list()!).getByRole('button', { name: /^Paint the garage, and what does the roof cost/ }).textContent).toContain(clock(30));
  });

  it('New and Waits for me have only their rows, and a part stands alone there', async () => {
    await openList();
    expect(filter(/^All$/)).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(filter(/^New 3$/));
    expect(texts()).toEqual([
      expect.stringContaining(`New. Garage${clock(30)}`), expect.stringContaining(`New. Roof${clock(30)}`), expect.stringContaining('New. Is the network fine?'),
    ]);
    expect(within(list()!).queryByRole('button', { name: /^Paint the garage/ })).toBeNull();
    fireEvent.click(filter(/^Waits for me 1$/));
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain('Why is the disk slow?');
  });

  it('shows a report that waits with its time and first sentence, and a click goes to what it asks', async () => {
    const waits = { question: 'Should I start them?', messageId: 'a40', position: 40, at: at(40) };
    let jump: ReturnType<typeof useQuestionsJump> = null;
    const Probe = () => { jump = useQuestionsJump(); return null; };
    await renderQuestions(<>{ui}<Probe /></>, { rows: [
      question(1, 'Why is the disk slow?', { answer: answerAt(2, 'The disk is almost full.') }),
      question(40, 'The test found two mistakes.', { id: 'a40', messageId: 'a40', asks: true, waits }),
    ] });
    fireEvent.click(button());
    expect(texts()).toEqual([
      `The test found two mistakes.${clock(40)}Waits for you: Should I start them?`,
      `Why is the disk slow?${clock(1)}The disk is almost full.`,
    ]);
    fireEvent.click(within(list()!).getByRole('button', { name: /^The test found two mistakes/ }));
    expect(jump!.request).toMatchObject({ messageId: 'a40', key: [at(40), 40, 0, 'a40'], isPlace: true });
  });

  it('says when a filter has nothing, and has no New where nothing is marked', async () => {
    await openList({ rows: [question(1, 'Why?', { answer: answerAt(2, 'So.') })], tracksSeen: false });
    expect(within(list()!).queryByRole('button', { name: /^New/ })).toBeNull();
    fireEvent.click(filter(/^Waits for me 0$/));
    expect(list()).toHaveTextContent('Nothing here.');
  });

  it('keeps a row in New that was seen while New is open', async () => {
    const { server, update } = await openList();
    fireEvent.click(filter(/^New 3$/));
    server.answer = () => Response.json({ complete: true, tracksSeen: true, rows: ROWS.map((row) => (row.id === 'q10' ? { ...row, isNew: false } : row)) });
    await update({ messages: [], isWorking: false });
    await update({ messages: [{ id: 'q60', role: 'user', text: '', createdAt: at(60), sequence: 60 }] });
    expect(filter(/^New 2$/)).toBeInTheDocument();
    expect(texts()).toHaveLength(3);
    fireEvent.click(filter(/^New 2$/));
    expect(texts()).toHaveLength(2);
  });

  it('draws 200 messages, and older ones when asked', async () => {
    await openList({ rows: Array.from({ length: 450 }, (_, i) => question(i, `Question ${i}?`)) });
    expect(texts()).toHaveLength(200);
    fireEvent.click(screen.getByRole('button', { name: 'Show older questions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show older questions' }));
    expect(texts()).toHaveLength(450);
    expect(screen.queryByRole('button', { name: 'Show older questions' })).toBeNull();
  });
});

describe('the list closes', () => {
  it('with Escape, and gives the focus back to the button', async () => {
    await openList();
    expect(list()).toHaveFocus();
    const outer = vi.fn();
    window.addEventListener('keydown', outer);
    fireEvent.keyDown(list()!, { key: 'Escape' });
    window.removeEventListener('keydown', outer);
    expect(list()).toBeNull();
    expect(button()).toHaveFocus();
    // Escape stops a running turn elsewhere.
    expect(outer).not.toHaveBeenCalled();
  });

  it('with a click outside, not with one inside', async () => {
    await openList();
    fireEvent.pointerDown(filter(/^All$/));
    expect(list()).not.toBeNull();
    fireEvent.pointerDown(document.body);
    expect(list()).toBeNull();
  });
});
