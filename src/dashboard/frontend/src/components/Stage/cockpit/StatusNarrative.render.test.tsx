import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AGENT_QUESTIONS_QUERY_KEY } from '../../../lib/agentQuestions';
import { useDashboardStore } from '../../../lib/store';
import { StatusNarrative } from './StatusNarrative';

// PAN-6327: the header shows the headline on every tab; the Overview Status
// section shows only the next-step sentence (part="next").

vi.mock('../../CommandDeck/ZoneCOverviewTabs/queries', () => ({
  useIssueCheckRunsQuery: () => ({ data: undefined }),
}));

function renderNarrative(props: Partial<Parameters<typeof StatusNarrative>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <StatusNarrative issueId="PAN-1" hasPlan workRunning {...props} />
    </QueryClientProvider>,
  );
}

describe('StatusNarrative parts', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    useDashboardStore.setState({ issuesRaw: [], derivedIssueStateByIssueId: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders the headline by default, with the next step in its title', () => {
    renderNarrative();
    const headline = screen.getByTestId('status-narrative');
    expect(headline).toHaveTextContent('The crew is writing code');
    expect(headline).toHaveAttribute('title', 'Up next: the reviewer checks the finished work. Nothing needs you yet.');
    expect(screen.queryByTestId('status-narrative-next')).toBeNull();
  });

  it('says what holds a merged issue, in the colour of what needs you, without a read of its history (PAN-7452)', () => {
    const show = (closeOut: Record<string, unknown>) => {
      useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'merged', closeOut } } } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
      const { unmount } = renderNarrative({ workRunning: false, showNext: true });
      const headline = screen.getByTestId('status-narrative');
      const shown = [headline.textContent, screen.getByTestId('status-narrative-next').textContent, headline.classList.contains('text-state-needs-you')];
      unmount();
      return shown;
    };
    const held = { status: 'held', reason: 'no merged pull request finishes it', details: '#7 merged without closing it.' };
    const words = ['Merged, not closed: no merged pull request finishes it', '#7 merged without closing it. Overdeck looks again by itself.'];
    expect(show({ ...held, needsYou: true })).toEqual([...words, true]);
    expect(show(held)).toEqual([...words, false]);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url)).filter((url) => url.endsWith('/activity'))).toEqual([]);
  });

  it('part="next" renders only the next sentence', () => {
    renderNarrative({ part: 'next' });
    expect(screen.getByTestId('status-narrative-next')).toHaveTextContent('Up next: the reviewer checks the finished work. Nothing needs you yet.');
    expect(screen.queryByTestId('status-narrative')).toBeNull();
  });

  it('does not say nothing needs you while a question names the issue (#5661)', () => {
    const client = new QueryClient();
    client.setQueryData(AGENT_QUESTIONS_QUERY_KEY, { questions: [{ id: 'q-1', issueId: null, title: 'Which tier for PAN-1?', status: 'open' }], endedIds: [] });
    render(<QueryClientProvider client={client}><StatusNarrative issueId="PAN-1" hasPlan workRunning part="next" /></QueryClientProvider>);
    expect(screen.getByTestId('status-narrative-next')).toHaveTextContent('A question is waiting for you.');
  });

  it('shows the headline for an issue id typed in lower case (PAN-7434)', () => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'ready' } } } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    renderNarrative({ issueId: 'pan-1', workRunning: false });
    expect(screen.getByTestId('status-narrative')).toHaveTextContent('Approved, waits for the merge');
  });

  it('part="next" says that it is checking while the state is unknown (PAN-7434)', () => {
    renderNarrative({ part: 'next', workRunning: false });
    expect(screen.getByTestId('status-narrative-next')).toHaveTextContent('Checking where this issue stands.');
  });

  it('shows nothing in the header while the state is unknown', () => {
    const { container } = renderNarrative({ workRunning: false, showNext: true });
    expect(container).toBeEmptyDOMElement();
  });

  it('showNext still renders the headline and the next sentence', () => {
    renderNarrative({ showNext: true });
    expect(screen.getByTestId('status-narrative')).toBeInTheDocument();
    expect(screen.getByTestId('status-narrative-next')).toBeInTheDocument();
  });
});
