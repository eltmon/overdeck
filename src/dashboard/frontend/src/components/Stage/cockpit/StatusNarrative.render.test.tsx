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

  it('says why automatic close-out leaves a merged issue open, from the issue history (PAN-7259)', async () => {
    const text = 'Automatic close-out leaves PAN-1 open: no merged pull request closes PAN-1: #7 merged without closing it';
    const item = { at: '2026-12-24T07:52:12.000Z', kind: 'activity', stage: null, level: 'info', source: 'cloister', link: null };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(String(url).endsWith('/api/issues/PAN-1/activity')
      ? { issueId: 'PAN-1', title: null, trail: [], items: [
        { ...item, id: 'other', text: 'Something else', details: null },
        { ...item, id: `auto-close-out-hold:PAN-1:x`, text, details: 'If it is finished already, run `pan close PAN-1`.' },
      ] }
      : {})));
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'merged' } } } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    renderNarrative({ workRunning: false, showNext: true });
    expect(await screen.findByText('Merged, but the issue is not finished')).toBeInTheDocument();
    expect(screen.getByTestId('status-narrative-next')).toHaveTextContent(`${text}. If it is finished already, run \`pan close PAN-1\`.`);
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

  it('showNext still renders the headline and the next sentence', () => {
    renderNarrative({ showNext: true });
    expect(screen.getByTestId('status-narrative')).toBeInTheDocument();
    expect(screen.getByTestId('status-narrative-next')).toBeInTheDocument();
  });
});
