import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../lib/store';
import { HappenedFeed } from './Stage/cockpit/HappenedFeed';
import { StatusNarrative } from './Stage/cockpit/StatusNarrative';
import { TasksPanel } from './TasksPanel';

vi.mock('./CommandDeck/ZoneCOverviewTabs/queries', () => ({
  useIssueCheckRunsQuery: () => ({ data: undefined }),
  useActivityQuery: () => ({ data: undefined }),
}));

const task = {
  id: 'only-task', title: 'Only task', status: 'pending',
  labels: [], blockedBy: [], blocks: [], createdAt: '2026-12-24T00:00:00Z',
};

const statusSentence = <StatusNarrative issueId="PAN-1" hasPlan={false} workRunning={false} />;
const happenedFeed = <HappenedFeed issueId="PAN-1" />;

function page(client: QueryClient, firstReader: ReactNode, tasksOpen: boolean) {
  return (
    <QueryClientProvider client={client}>
      {firstReader}
      {tasksOpen && <TasksPanel issueId="PAN-1" />}
    </QueryClientProvider>
  );
}

function answerPlanWith(status: number) {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url === '/api/issues/PAN-1/tasks') return Response.json({ issueId: 'PAN-1', workspacePath: '/tmp/PAN-1', tasks: [task] });
    if (url === '/api/workspaces/PAN-1/plan') return Response.json({ error: 'No plan' }, { status });
    throw new Error(`Unexpected fetch: ${url}`);
  }));
}

// PAN-7243: every reader of ['plan', issueId] shares one cache entry, so the first one decides what the rest see.
describe('TasksPanel after another reader has read the plan', () => {
  beforeEach(() => {
    useDashboardStore.setState({ issuesRaw: [], derivedIssueStateByIssueId: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each([
    ['the status sentence', 'a missing plan', statusSentence, 404],
    ['the Happened feed', 'a missing plan', happenedFeed, 404],
    ['the status sentence', 'a failed read', statusSentence, 500],
  ])('lists the tasks when %s got %s first', async (_reader, _answer, firstReader, status) => {
    answerPlanWith(status);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(page(client, firstReader, false));
    await waitFor(() => expect(client.getQueryState(['plan', 'PAN-1'])?.fetchStatus).toBe('idle'));

    rerender(page(client, firstReader, true));

    expect(await screen.findByText('Only task')).toBeInTheDocument();
  });
});
