/** PAN-8026, PAN-8033 — "Latest" on the Overview: the newest of the story, how long it runs, and its open pages. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionAgent } from '../../lib/agentConversation';
import { useDashboardStore } from '../../lib/store';
import type { Issue } from '../../types';
import type { IssueConversation } from '../issue-detail/useIssueConversations';
import { LatestWork } from './LatestWork';
import { shownSession } from './shownSession';

vi.mock('../chat/useConversationMessagesStream', () => ({
  conversationMessagesQueryKey: (name: string) => ['conversation-messages', name] as const,
  useConversationMessagesStream: () => ({ enabled: false, receivedFirstPayload: false }),
  shouldStreamConversationMessages: () => false,
}));

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const agent = (over: Partial<SessionAgent> = {}): SessionAgent => ({ id: 'agent-pan-1', issueId: 'PAN-1', role: 'work', status: 'running', startedAt: minutesAgo(30), model: 'claude-opus-5', harness: 'claude-code', ...over });
const CONVERSATION = { id: 7, name: 'conv-seven', title: 'Fix the login', issueId: 'PAN-1', createdAt: minutesAgo(30), endedAt: null, sessionAlive: true, model: 'claude-opus-5', harness: 'claude-code' } as unknown as IssueConversation;

let messages: unknown[];
let tabs: unknown[];
const onOpenStory = vi.fn();

function show({ agents = [], conversations = [], listsLoaded = true, issue = {} }: { agents?: SessionAgent[]; conversations?: IssueConversation[]; listsLoaded?: boolean; issue?: Partial<Issue> } = {}) {
  useDashboardStore.setState({ agentsById: Object.fromEntries(agents.map((each) => [each.id, each])) } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <LatestWork
        issueId="PAN-1"
        issue={{ identifier: 'PAN-1', title: 'Remember the project', ...issue } as Issue}
        session={shownSession(agents, conversations, agents[0]?.id ?? conversations[0]?.name ?? null)}
        listsLoaded={listsLoaded}
        onOpenStory={onOpenStory}
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  onOpenStory.mockReset();
  messages = [{ id: 'u1', role: 'user', text: 'Go', createdAt: minutesAgo(29) }, { id: 'a1', role: 'assistant', text: 'The test passes.', createdAt: minutesAgo(5) }];
  tabs = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('/api/browser/tabs')) return Response.json({ tabs });
    if (/\/(messages|conversation)(\?|$)/.test(url)) return Response.json({ messages, workLog: [], streaming: false });
    return Response.json({});
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('LatestWork', () => {
  it('does not say that nothing happened before the sessions are known', () => {
    show({ listsLoaded: false });
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(screen.queryByText(/Nothing has happened yet/)).toBeNull();
  });

  it('says that nothing has happened for an issue without a session, and offers no story', () => {
    show();
    expect(screen.getByText(/Nothing has happened yet/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'The whole story' })).toBeNull();
  });

  it('says how long the agent has worked', () => {
    show({ agents: [agent()] });
    expect(screen.getByText('started 30m ago')).toBeInTheDocument();
  });

  it('estimates the rest from the finished tasks', () => {
    show({ agents: [agent()], issue: { taskCounts: { completed: 2, total: 4 } as Issue['taskCounts'] } });
    expect(screen.getByText('started 30m ago · about 30m to go')).toBeInTheDocument();
  });

  it('says no time for an agent that has stopped, and keeps its story', async () => {
    show({ agents: [agent({ status: 'stopped' })] });
    expect(await screen.findByText('The test passes.')).toBeInTheDocument();
    expect(screen.queryByText(/^started/)).toBeNull();
  });

  it('tells the story of a linked conversation, without a working time', async () => {
    show({ conversations: [CONVERSATION] });
    expect(await screen.findByText('The test passes.')).toBeInTheDocument();
    expect(screen.queryByText(/^started/)).toBeNull();
  });

  it('opens the whole story', () => {
    show({ agents: [agent()] });
    fireEvent.click(screen.getByRole('button', { name: 'The whole story' }));
    expect(onOpenStory).toHaveBeenCalledTimes(1);
  });

  it('lists the open browser pages also when no session is left', async () => {
    tabs = [{ tabId: 'tab-1', navStatus: { _tag: 'Success', url: 'http://localhost:5173/', title: 'Login' } }];
    show();
    expect(await screen.findByRole('link', { name: /Login/ })).toBeInTheDocument();
  });
});
