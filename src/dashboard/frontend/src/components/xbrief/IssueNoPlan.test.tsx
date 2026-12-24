/** PAN-7198: what the Plan tab says when an issue has no plan. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../../lib/store';
import type { DerivedIssueState, Issue } from '../../types';
import { useIssueRecord } from '../issue-view/useIssueRecord';
import { IssueNoPlan } from './IssueNoPlan';

vi.mock('../chat/ChatMarkdown', () => ({ ChatMarkdown: ({ text }: { text: string }) => <div data-testid="markdown">{text}</div> }));
vi.mock('../issue-view/useIssueRecord', () => ({ useIssueRecord: vi.fn() }));

const LONG = 'The full description. '.repeat(60).trim();

function show(plan: DerivedIssueState['plan'], answer: () => Response, record: Partial<Issue> | null = { description: LONG }) {
  const fetchBrief = vi.fn(async (_url: string) => answer());
  vi.stubGlobal('fetch', fetchBrief);
  vi.mocked(useIssueRecord).mockReturnValue(record ? { issue: record as Issue, status: 'ready' } : { issue: null, status: 'unavailable' });
  useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'working', ...(plan ? { plan } : {}) } } });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <IssueNoPlan issueId="PAN-1" />
    </QueryClientProvider>,
  );
  return fetchBrief;
}
const brief = (over: object = {}) => () => Response.json({
  brief: { text: 'Do this for PAN-1', truncated: false, source: 'brief-file', conversation: { name: 'hoff', title: 'The handoff' }, ...over },
});
const none = () => Response.json({ brief: null });
const heading = () => screen.findByRole('heading');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useDashboardStore.setState({ derivedIssueStateByIssueId: {} });
});

describe('IssueNoPlan', () => {
  it('shows the brief of an issue that was started without a plan', async () => {
    const fetchBrief = show('missing', brief());
    expect(screen.getByText('This issue was started without a plan.')).toBeInTheDocument();
    expect(await heading()).toHaveTextContent('What the agent worked from: the handoff brief');
    expect(fetchBrief).toHaveBeenCalledWith('/api/issues/PAN-1/brief');
    expect(screen.getByTestId('markdown')).toHaveTextContent('Do this for PAN-1');
    expect(screen.getByText('From the conversation “The handoff”')).toBeInTheDocument();
    expect(screen.queryByText('The brief is longer than what is shown here.')).toBeNull();
  });

  it('names a handoff document, and says that a long brief is cut', async () => {
    show('unrecorded', brief({ truncated: true, source: 'handoff-doc', conversation: { name: 'hoff', title: null } }));
    expect(await heading()).toHaveTextContent('What the agent worked from: the handoff document');
    expect(screen.getByText('The brief is longer than what is shown here.')).toBeInTheDocument();
    expect(screen.queryByText(/From the conversation/)).toBeNull();
  });

  it.each([
    ['missing', 'This issue was started without a plan.', 'What the agent worked from: the issue’s description'],
    ['unrecorded', 'No plan is on record for this issue.', 'The issue’s description'],
  ] as const)('shows the full description without a brief (%s)', async (plan, sentence, title) => {
    show(plan, none);
    expect(screen.getByText(sentence)).toBeInTheDocument();
    expect(await heading()).toHaveTextContent(title);
    expect(screen.getByTestId('markdown')).toHaveTextContent(LONG);
  });

  it('shows the description when the brief cannot be read', async () => {
    show('missing', () => Response.json({}, { status: 403 }));
    expect(await screen.findByTestId('markdown')).toHaveTextContent(LONG);
  });

  it.each([[undefined, 'This issue has no plan yet.'], ['planning', 'A plan is being written now.']] as const)('asks for no brief before work went on (%s)', async (plan, sentence) => {
    const fetchBrief = show(plan, brief());
    expect(screen.getByText(sentence)).toBeInTheDocument();
    expect(await heading()).toHaveTextContent('The issue’s description');
    expect(fetchBrief).not.toHaveBeenCalled();
  });

  it('says when there is no description, or when it is cut or cannot be loaded', async () => {
    show(undefined, none, { description: ' ' });
    expect(screen.getByText('The issue has no description.')).toBeInTheDocument();
    cleanup();
    show(undefined, none, { description: 'Start', descriptionTruncated: true });
    expect(screen.getByText('The description is longer than what is shown here.')).toBeInTheDocument();
    cleanup();
    show(undefined, none, null);
    await waitFor(() => expect(screen.getByText('The description could not be loaded.')).toBeInTheDocument());
  });
});
