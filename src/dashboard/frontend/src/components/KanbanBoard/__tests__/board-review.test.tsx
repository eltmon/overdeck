/**
 * PAN-6511 (WI-7, D-7/D-8) — a ready Board card's "Review changes" button,
 * alongside the existing Merge to main confirmation and the head refusal.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DerivedIssueState, Issue } from '../../../types';
import { useDashboardStore } from '../../../lib/store';
import { DialogProvider } from '../../DialogProvider';
import { WorkBoard } from '../../../test-utils/WorkBoard';
import { IssueCard } from '../../KanbanBoard';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn(), loading: vi.fn(), info: vi.fn(), dismiss: vi.fn() } }));

const READY_DERIVED: DerivedIssueState = {
  issueId: 'TEST-123',
  state: 'ready',
  pr: { url: 'https://example.com/pr/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
};

const IN_REVIEW_DERIVED: DerivedIssueState = { issueId: 'TEST-123', state: 'in_review' };

function createBoardIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: 'issue-1',
    identifier: 'TEST-123',
    title: 'Test issue',
    description: '',
    status: 'In Review',
    state: 'in_review',
    priority: 3,
    labels: [],
    url: 'https://test.com/TEST-123',
    createdAt: '2026-05-18T00:00:00.000Z',
    updatedAt: '2026-05-18T00:00:00.000Z',
    source: 'github',
    ...overrides,
  } as Issue;
}

type FetchHandler = (url: string, init?: RequestInit) => Promise<Response> | Response | undefined;

// The card's background requests (settings, harness policy, pending input)
// are not under test, and some fire from effect chains that outlive a given
// test's render. Stub fetch once for the whole file — like
// cards/KanbanCards.jira.test.tsx — so a late request never reaches the
// shared setup's unmocked-network guard; each test narrows via `mergeHandler`.
let mergeHandler: FetchHandler = () => undefined;

beforeAll(() => {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input.toString();
    if (url.endsWith('/api/dashboard/session')) {
      return new Response(JSON.stringify({ csrfToken: 'test-csrf-token' }), { headers: { 'Content-Type': 'application/json' } });
    }
    const handled = await mergeHandler(url, init);
    if (handled) return handled;
    return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
  }));
});

afterAll(() => {
  vi.unstubAllGlobals();
});

function renderIssueCard(derived: DerivedIssueState | undefined, issue: Issue = createBoardIssue()) {
  useDashboardStore.setState({
    issuesRaw: [issue],
    agentsById: {},
    derivedIssueStateByIssueId: derived ? { [issue.identifier]: derived } : {},
    backendPanesById: {},
  } as Parameters<typeof useDashboardStore.setState>[0]);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <DialogProvider>
        <IssueCard issue={issue} standing={null} isSelected={false} onSelect={() => {}} />
      </DialogProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mergeHandler = () => undefined;
  useDashboardStore.setState({
    drawer: { issueId: null, tab: 'overview' },
  } as Parameters<typeof useDashboardStore.setState>[0]);
});

afterEach(() => {
  cleanup();
});

describe('Board card Review changes (PAN-6511)', () => {
  it('board-review-changes.ac1: renders only for a ready card', () => {
    const { unmount } = renderIssueCard(READY_DERIVED);
    expect(screen.getByTestId('board-review-changes-TEST-123')).toBeInTheDocument();
    unmount();

    renderIssueCard(IN_REVIEW_DERIVED);
    expect(screen.queryByTestId('board-review-changes-TEST-123')).not.toBeInTheDocument();
  });

  it('board-review-changes.ac2: opens the drawer on the files tab', () => {
    renderIssueCard(READY_DERIVED);

    fireEvent.click(screen.getByTestId('board-review-changes-TEST-123'));

    expect(useDashboardStore.getState().drawer.issueId).toBe('TEST-123');
    expect(useDashboardStore.getState().drawer.tab).toBe('files');
  });

  it('board-review-changes.ac3: confirms before merging, Cancel posts nothing, confirming posts exactly once', async () => {
    const mergeCalls: string[] = [];
    mergeHandler = (url) => {
      if (url === '/api/issues/TEST-123/merge') {
        mergeCalls.push(url);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return undefined;
    };
    renderIssueCard(READY_DERIVED);
    fireEvent.pointerEnter(screen.getByTestId('issue-card-TEST-123'));

    fireEvent.click(await screen.findByTestId('issue-action-merge'));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
    expect(mergeCalls).toHaveLength(0);

    fireEvent.click(screen.getByTestId('issue-action-merge'));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Merge to main' }));

    await waitFor(() => expect(mergeCalls).toHaveLength(1));
  });

  it('board-review-changes.ac4: shows the server error and keeps Merge to main on the card', async () => {
    const message = 'Cannot merge: PR is not approved at PR HEAD abc123 (needs a review approving that commit)';
    mergeHandler = (url) => (url === '/api/issues/TEST-123/merge' ? new Response(JSON.stringify({ error: message }), { status: 400 }) : undefined);
    renderIssueCard(READY_DERIVED);
    fireEvent.pointerEnter(screen.getByTestId('issue-card-TEST-123'));

    fireEvent.click(await screen.findByTestId('issue-action-merge'));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Merge to main' }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('TEST-123 was not merged', expect.objectContaining({ description: message })));
    expect(screen.getByTestId('issue-action-merge')).toBeInTheDocument();
  });

  it('board-review-changes.ac5: j, Enter, m and a send no request to the merge endpoint', async () => {
    const mergeCalls: string[] = [];
    mergeHandler = (url) => {
      if (url === '/api/issues/TEST-123/merge') mergeCalls.push(url);
      return undefined;
    };
    useDashboardStore.setState({
      drawer: { issueId: null, tab: 'overview' },
      issuesRaw: [createBoardIssue()],
      agentsById: {},
      derivedIssueStateByIssueId: { 'TEST-123': READY_DERIVED },
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <DialogProvider>
          <WorkBoard />
        </DialogProvider>
      </QueryClientProvider>,
    );
    await screen.findByTestId('issue-card-TEST-123');

    fireEvent.keyDown(document, { key: 'j' });
    fireEvent.keyDown(document, { key: 'Enter' });
    fireEvent.keyDown(document, { key: 'm' });
    fireEvent.keyDown(document, { key: 'a' });

    expect(mergeCalls).toHaveLength(0);
  });

  it('board-review-changes.ac6 (CodeRabbit): Enter on a focused action-row button never reaches the Board keydown listener', () => {
    const docKeydown = vi.fn();
    document.addEventListener('keydown', docKeydown);
    try {
      renderIssueCard(READY_DERIVED);
      const button = screen.getByTestId('board-review-changes-TEST-123');
      button.focus();

      fireEvent.keyDown(button, { key: 'Enter' });

      expect(docKeydown).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', docKeydown);
    }
  });
});
