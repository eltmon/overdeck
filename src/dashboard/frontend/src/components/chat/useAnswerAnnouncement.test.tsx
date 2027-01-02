/** PAN-8432 — a finished answer is spoken once, and history never. The announcer and its live region are the real ones. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installAnnouncer, resetAnnouncerForTests } from '../../lib/announcer';
import { resetComposerStore, useComposerStore } from '../../lib/composerStore';
import type { ChatMessage } from './chat-types';
import { ConversationPermissionCard } from './ConversationPermissionCard';
import { spokenAnswer, useAnswerAnnouncement } from './useAnswerAnnouncement';

const pendingInput = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock('../../lib/useDecisions', () => ({ fetchConversationPendingInput: () => Promise.resolve(pendingInput.rows) }));

const AT = '2027-01-01T10:00:00.000Z';
const user = (id: string): ChatMessage => ({ id, role: 'user', text: 'Go on', createdAt: AT });
const answer = (id: string, text: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id, role: 'assistant', text, createdAt: AT, completedAt: AT, ...extra });
const HISTORY = [user('u1'), answer('a1', 'Old answer.')];

interface PanelProps { messages: ChatMessage[]; name?: string; busy?: boolean; ready?: boolean }

function Panel({ messages, name = 'conv', busy = false, ready = true }: PanelProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  useAnswerAnnouncement({ name, title: 'Orca study', serverMessages: messages, busy, ready, rootRef });
  return <div data-conversation-panel=""><textarea aria-label="Message" /><div ref={rootRef} /></div>;
}

let log: string[];
let observer: MutationObserver;
/** Everything that the live region got, also what it has removed again. */
const spoken = () => {
  for (const { addedNodes } of observer.takeRecords()) for (const node of addedNodes) log.push(node.textContent ?? '');
  return log;
};
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

/** Opens the conversation and lets its history become known. */
function open(props: PanelProps = { messages: HISTORY }) {
  const view = render(<Panel {...props} />);
  wait(2_000);
  return (next: PanelProps) => view.rerender(<Panel {...next} />);
}

beforeEach(() => {
  vi.useFakeTimers();
  resetAnnouncerForTests();
  installAnnouncer();
  log = [];
  observer = new MutationObserver(() => {});
  observer.observe(screen.getByTestId('announcer'), { childList: true });
});

afterEach(() => {
  cleanup();
  observer.disconnect();
  resetComposerStore();
  vi.useRealTimers();
});

describe('useAnswerAnnouncement', () => {
  it('speaks a finished answer once, without the title while the focus is in the panel', () => {
    const show = open();
    screen.getByLabelText('Message').focus();
    const messages = [...HISTORY, user('u2'), answer('a2', '**All** tests passed.')];
    show({ messages: messages.slice(0, 3), busy: true });
    show({ messages });
    wait(1_249);
    expect(spoken()).toEqual([]);
    wait(1);
    expect(spoken()).toEqual(['Answer: All tests passed.']);
    show({ messages: [...messages] });
    wait(10_000);
    expect(spoken()).toHaveLength(1);
  });

  it('names the conversation when the focus is somewhere else', () => {
    open()({ messages: [...HISTORY, answer('a2', 'Done.')] });
    wait(2_000);
    expect(spoken()).toEqual(['Answer from Orca study: Done.']);
  });

  it('speaks once when two panels show the conversation', () => {
    const both = (messages: ChatMessage[]) => <><Panel messages={messages} /><Panel messages={messages} /></>;
    const view = render(both(HISTORY));
    wait(2_000);
    view.rerender(both([...HISTORY, answer('a2', 'Done.')]));
    wait(2_000);
    expect(spoken()).toHaveLength(1);
  });

  it('is silent about history: on load, when its rows come late, for an older page, after a switch and after a rewind', () => {
    const view = render(<Panel messages={[]} ready={false} />);
    view.rerender(<Panel messages={[]} />);
    wait(500);
    view.rerender(<Panel messages={HISTORY} />);
    wait(5_000);
    view.rerender(<Panel messages={[user('u0'), answer('a0', 'Older answer.'), ...HISTORY, user('u2')]} />);
    wait(5_000);
    view.rerender(<Panel messages={HISTORY} />);
    wait(5_000);
    view.rerender(<Panel name="other" messages={[user('x1'), answer('x2', 'Answer of another conversation.')]} />);
    wait(5_000);
    expect(spoken()).toEqual([]);
  });

  it('is silent while the text is written, and speaks when a text that was open at the start is finished', () => {
    const writing = answer('a2', 'All tests', { completedAt: undefined, streaming: true });
    const show = open({ messages: [...HISTORY, writing], busy: true });
    show({ messages: [...HISTORY, writing] });
    wait(5_000);
    expect(spoken()).toEqual([]);
    show({ messages: [...HISTORY, answer('a2', 'All tests passed.')] });
    wait(2_000);
    expect(spoken()).toEqual(['Answer from Orca study: All tests passed.']);
  });

  it('is silent about a text that a tool call follows within a second', () => {
    const show = open();
    const messages = [...HISTORY, answer('a2', 'I look at the file.')];
    show({ messages });
    wait(900);
    show({ messages, busy: true });
    wait(5_000);
    show({ messages: [...messages, answer('a3', 'The file is fine.')] });
    wait(2_000);
    expect(spoken()).toEqual(['Answer from Orca study: The file is fine.']);
  });

  it('puts a sent message, a permission prompt and the answer into the one live region, once each', () => {
    const permission = {
      signature: 'rm', answerable: true, agentLabel: 'Main agent', agentKey: 'main', toolName: 'Bash', header: null, clipped: false,
      inputPreview: null, detailLines: ['rm old-list.txt'], reason: null, options: [], since: AT,
    };
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    pendingInput.rows = [{ name: 'conv', pendingPermission: permission }];
    client.setQueryData(['conv-ask-user-question'], pendingInput.rows);
    const page = (messages: ChatMessage[]) => (
      <QueryClientProvider client={client}><Panel messages={messages} /><ConversationPermissionCard conversationName="conv" /></QueryClientProvider>
    );
    const view = render(page(HISTORY));
    wait(2_000);
    act(() => useComposerStore.getState().acknowledgeOptimistic('conv', 'Go on', 'client-1'));
    wait(2_000);
    view.rerender(page([...HISTORY, user('u2'), answer('a2', 'Done.')]));
    wait(2_000);
    expect(spoken()).toEqual([
      'Permission needed. Main agent · Bash: rm old-list.txt', 'Message sent.', 'Answer from Orca study: Done.',
    ]);
    expect(screen.getAllByTestId('announcer')).toHaveLength(1);
  });
});

describe('spokenAnswer', () => {
  it('cuts a long answer at a word', () => {
    expect(spokenAnswer(`${'a'.repeat(299)} b`)).toBe(`${'a'.repeat(299)}… More in the conversation.`);
    expect(spokenAnswer('a'.repeat(300))).toBe('a'.repeat(300));
  });

  it('leaves out code and status lines', () => {
    expect(spokenAnswer('## Result\n\nRun this:\n\n```sh\nnpm test\n```\n\nThen wait.')).toBe('Result Run this: Code block. Then wait.');
    expect(spokenAnswer('flywheel-tick: tick=3 phase=watch')).toBe('');
  });
});
