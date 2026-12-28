/** PAN-7670 WI-5: the button in its three places, and when the questions are read. */
import { act, fireEvent, screen } from '@testing-library/react';
import { FileX } from 'lucide-react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { QuestionRow } from '@overdeck/contracts';
import type { Conversation } from '../../../CommandDeck/ConversationList';
import { EmbeddedBookmarksBar } from '../../bookmarks/BookmarksButton';
import { ConversationHeader, type ConversationHeaderProps } from '../../header/ConversationHeader';
import { QuestionsButton } from '../QuestionsButton';
import type { WorkLogEntry } from '../../chat-types';
import { answerAt, at, message, MESSAGES, question, renderQuestions, ROWS } from './questionsFixture';

vi.mock('../../header/headerChanges', () => ({
  HeaderDockButtons: () => null,
  StageHeaderChanges: ({ children }: { children: (changes: null) => ReactNode }) => children(null),
}));
vi.mock('../../header/ConversationStatusLine', () => ({ ConversationStatusLine: () => null }));
vi.mock('../../header/ConversationHeaderMenu', () => ({ ConversationHeaderMenu: () => null }));
vi.mock('../../../skills/SkillsButton', () => ({ SkillsButton: () => null }));

const header = (
  <ConversationHeader
    {...({
      conversation: { id: 7, name: 'conv-a', tmuxSession: 'conv-a', status: 'ended', cwd: '/srv', issueId: null, createdAt: '2026-12-05T00:00:00Z', endedAt: null, lastAttachedAt: null, sessionAlive: false } as Conversation,
      viewMode: 'conversation', effectiveViewMode: 'conversation', onViewMode: () => {}, showTerminal: false, isWorking: false,
      working: { label: '', Icon: FileX, iconClass: '' }, status: { color: 'gray', label: 'Ended', hollow: true }, machineState: 'local',
      aboutOpen: false, onToggleAbout: () => {}, hideToolCalls: false, onToggleHideToolCalls: () => {},
      convMutations: { isStopPending: () => false }, archivePending: false, subagentCount: 0, onToggleSubagents: () => {},
    } as unknown as ConversationHeaderProps)}
  />
);
const button = () => screen.queryByRole('button', { name: /^My questions/ });

afterEach(() => {
  vi.unstubAllGlobals();
  delete (globalThis as { __OVERDECK_NATIVE__?: boolean }).__OVERDECK_NATIVE__;
});

describe('the button', () => {
  it.each([
    ['in the header', header, false], ['in the header on the phone', header, true], ['in an embedded panel', <EmbeddedBookmarksBar key="bar" />, false],
  ])('says what is new and what waits %s', async (_place, place, native) => {
    if (native) (globalThis as { __OVERDECK_NATIVE__?: boolean }).__OVERDECK_NATIVE__ = true;
    const { server } = await renderQuestions(place);
    expect(button()).toHaveTextContent('My questions3 new, 1 waits for you');
    fireEvent.click(button()!);
    expect(button()).toHaveAttribute('aria-expanded', 'true');
    expect(server.onOpen).toHaveBeenCalledOnce();
    fireEvent.click(button()!);
    expect(button()).toHaveAttribute('aria-expanded', 'false');
  });

  it.each([['the header', header], ['an embedded panel', <EmbeddedBookmarksBar key="bar" />]])('is not in %s without a question', async (_place, place) => {
    await renderQuestions(place, { rows: [] });
    expect(button()).toBeNull();
  });

  const waiting = (minute: number): QuestionRow => question(minute, 'x', { waits: { question: 'y?', messageId: 'a', position: 1, at: '' } });
  it.each<[string, QuestionRow[], string]>([
    ['nothing new', [question(1, 'x', { answer: answerAt(2, 'z') })], 'My questions'],
    ['two that wait', [waiting(1), waiting(2)], 'My questions2 wait for you'],
    ['one new', [question(1, 'x', { isNew: true })], 'My questions1 new'],
  ])('with %s', async (_name, rows, text) => {
    await renderQuestions(<QuestionsButton />, { rows });
    expect(button()?.textContent).toBe(text);
  });
});

describe('the requests', () => {
  it('one on opening, one for a new message, and one for a finished turn', async () => {
    const { asked, update } = await renderQuestions(<QuestionsButton />);
    expect(asked()).toEqual(['/api/conversations/conv-a/questions']);

    const sent = [...MESSAGES, message('q5', 5, 'user')];
    // The row of the browser itself is not in the transcript yet.
    await update({ messages: [...MESSAGES, message('optimistic-1', 5, 'user', { sequence: undefined })], isWorking: true });
    expect(asked()).toEqual([]);
    await update({ messages: sent, isWorking: true });
    expect(asked()).toHaveLength(1);

    const note = [...sent, message('a6', 6, 'assistant')];
    await update({ messages: note, isWorking: true });
    await update({ messages: [...note, message('a7', 7, 'assistant', { completedAt: undefined, streaming: true })], isWorking: true });
    expect(asked()).toEqual([]);
    const done = [...note, message('a7', 7, 'assistant')];
    await update({ messages: done });
    expect(asked()).toHaveLength(1);

    // A paint with the same messages: scrolling, typing, another row of the list.
    await update({ messages: [...done] });
    expect(asked()).toEqual([]);
  });

  it('one for a question in a dialog without a text, and one for its answer', async () => {
    const { asked, update } = await renderQuestions(<QuestionsButton />);
    asked();
    const messages = [...MESSAGES, message('q5', 5, 'user')];
    await update({ messages, isWorking: true });
    asked();
    const tool = (id: string, minute: number, extra: Partial<WorkLogEntry> = {}): WorkLogEntry => ({ id, createdAt: at(minute), label: 'x', toolTitle: 'Bash', tone: 'tool', sequence: minute, ...extra });
    const old = tool('t0', 3, { toolTitle: 'AskUserQuestion', result: 'yes' });
    await update({ messages, workLog: [old, tool('t1', 6)], isWorking: true });
    expect(asked()).toEqual([]);
    const ask = tool('t2', 7, { toolTitle: 'AskUserQuestion' });
    await update({ messages, workLog: [old, tool('t1', 6), ask], isWorking: true });
    expect(asked()).toHaveLength(1);
    await update({ messages, workLog: [old, tool('t1', 6), { ...ask, result: 'Green' }, tool('t3', 8)], isWorking: true });
    expect(asked()).toHaveLength(1);
    await update({ messages, workLog: [old, tool('t1', 6), { ...ask, result: 'Green' }, tool('t3', 8), tool('t4', 9)], isWorking: true });
    expect(asked()).toEqual([]);
  });

  it('one when the window comes back', async () => {
    const { asked, settle } = await renderQuestions(<QuestionsButton />);
    asked();
    act(() => { window.dispatchEvent(new Event('visibilitychange')); });
    await settle();
    expect(asked()).toHaveLength(1);
  });

  it('asks again until the transcript was read', async () => {
    const { server, asked, update } = await renderQuestions(<QuestionsButton />);
    asked();
    const answers = [{ complete: false, tracksSeen: true, rows: [] }, { complete: false, tracksSeen: true, rows: [] }, { complete: true, tracksSeen: true, rows: ROWS.slice(0, 1) }];
    server.answer = () => Response.json(answers.shift());
    await update({ messages: [...MESSAGES, message('q5', 5, 'user')] });
    expect(asked()).toHaveLength(3);
    expect(button()).toHaveTextContent('My questions1 waits for you');
  });

  it('none for a conversation without messages, and the agent route for an agent session', async () => {
    const empty = await renderQuestions(<QuestionsButton />, { messages: [] });
    expect(empty.asked()).toEqual([]);
    await empty.update({});
    expect(empty.asked()).toHaveLength(1);
    empty.unmount();
    const agent = await renderQuestions(<QuestionsButton />, { agentId: 'agent-pan-9' });
    expect(agent.asked()).toEqual(['/api/agents/agent-pan-9/conversation/questions']);
  });

  it.each([
    ['an older server', () => new Response('{"error":"Not found"}', { status: 404 })],
    ['another answer', () => Response.json([])],
  ])('%s has no button', async (_name, answer) => {
    const { server, update } = await renderQuestions(<QuestionsButton />, { messages: [] });
    server.answer = answer;
    await update({});
    expect(button()).toBeNull();
  });

  it('keeps the rows when a request fails, and shows nothing of another conversation', async () => {
    const { server, update } = await renderQuestions(<QuestionsButton />);
    fireEvent.click(button()!);
    server.answer = () => new Response('', { status: 500 });
    await update({ messages: [...MESSAGES, message('q5', 5, 'user')] });
    expect(button()).toHaveTextContent('3 new');
    await update({ name: 'conv-b' });
    expect(button()).toBeNull();
    server.answer = () => Response.json({ complete: true, tracksSeen: true, rows: ROWS });
    await update({ name: 'conv-b', messages: [...MESSAGES, message('q6', 6, 'user')] });
    expect(button()).toHaveAttribute('aria-expanded', 'false');
  });
});
