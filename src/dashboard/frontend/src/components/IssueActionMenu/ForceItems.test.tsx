/** PAN-8036: the force rows under Danger in the menu of an open issue. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { loading: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn(), dismiss: vi.fn() } }));

import { requestIssueMerge } from '../../lib/issueMerge';
import { useMenuOpen } from '../../lib/menuOpenState';
import { useDashboardStore } from '../../lib/store';
import type { Issue } from '../../types';
import { DialogProvider, useConfirm } from '../DialogProvider';
import { IssueActionMenu } from './IssueActionMenu';

const PR = { url: 'https://github.com/acme/api/pull/12', number: 12, reviewState: 'none', checks: 'red', mergeable: true };
const BOTH = [PR.url, 'https://github.com/acme/web/pull/7'];
let posts: string[];

function setIssue(state: string, pr?: object) {
  useDashboardStore.setState({
    issuesRaw: [{ id: 'PAN-1', identifier: 'PAN-1', title: 'One', status: 'In Progress', state: 'in_progress', priority: 2, labels: [], url: 'https://example.test/1', createdAt: '', updatedAt: '', hasPlan: true, hasTasks: true } as unknown as Issue],
    agentsById: {}, backendPanesById: {},
    derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state, attention: [], ...(pr ? { pr } : {}) } },
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
}

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
function NormalMerge() {
  const confirm = useConfirm();
  return <button type="button" onClick={() => void requestIssueMerge({ queryClient: client(), confirm }, 'PAN-1')}>normal merge</button>;
}

function openMenu(planAhead = true) {
  render(
    <QueryClientProvider client={client()}>
      <DialogProvider>
        <IssueActionMenu issueId="PAN-1" mode="next-step" menuScope="drawer" planAhead={planAhead} />
        <NormalMerge />
      </DialogProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
  const danger = screen.queryByText('Danger');
  if (danger) fireEvent.click(danger);
}

beforeEach(() => {
  posts = [];
  useMenuOpen.setState({ openMenuKey: null });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST' && url.startsWith('/api/issues/')) posts.push(url);
    return Response.json({});
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('ForceItems', () => {
  it('stand at the end of Danger for a red pull request', () => {
    setIssue('in-review', PR);
    openMenu();
    const danger = document.querySelector<HTMLElement>('[data-issue-action-section="danger"]')!;
    expect(within(danger).getAllByRole('menuitem').slice(-2).map((item) => item.textContent)).toEqual(['Force approve…', 'Force merge…']);
  });

  it.each<[string, string, object | undefined, boolean]>([
    ['a ready issue', 'ready', { ...PR, checks: 'green', reviewState: 'approved' }, true],
    ['a merged issue', 'merged', { ...PR, merged: true }, true],
    ['an issue without a pull request', 'working', undefined, true],
    ['the menu of a list row', 'in-review', PR, false],
  ])('are not there for %s', (_name, state, pr, planAhead) => {
    setIssue(state, pr);
    openMenu(planAhead);
    expect(screen.getByTestId('issue-action-overflow-menu')).toBeInTheDocument();
    expect(screen.queryByTestId('force-approve')).toBeNull();
    expect(screen.queryByTestId('force-merge')).toBeNull();
  });

  it.each([
    ['force-approve', 'Force approve PAN-1?', 'Force approve', '/api/issues/PAN-1/forge-approve'],
    ['force-merge', 'Force merge PAN-1?', 'Force merge', '/api/issues/PAN-1/forge-merge'],
  ])('%s asks for the word, and Cancel sends nothing', async (row, title, button, url) => {
    setIssue('in-review', PR);
    openMenu();
    fireEvent.click(screen.getByTestId(row));
    expect(screen.queryByTestId('issue-action-overflow-menu')).toBeNull();
    expect(await screen.findByText(title)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText(title)).toBeNull());
    expect(posts).toEqual([]);

    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    fireEvent.click(screen.getByText('Danger'));
    fireEvent.click(screen.getByTestId(row));
    expect(await screen.findByRole('button', { name: button })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Confirmation text'), { target: { value: button } });
    fireEvent.click(screen.getByRole('button', { name: button }));
    await waitFor(() => expect(posts).toEqual([url]));
  });

  it('name the same two pull requests as the normal merge question', async () => {
    setIssue('in-review', { ...PR, openPrUrls: BOTH });
    openMenu();
    fireEvent.click(screen.getByTestId('force-merge'));
    expect(await screen.findByText(/This merges api #12 and web #7 on GitHub now\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByText('normal merge'));
    expect(await screen.findByText('Merge the 2 pull requests of PAN-1?')).toBeInTheDocument();
    const message = document.getElementById('dialog-message')!.textContent;
    expect(message).toContain('• api #12');
    expect(message).toContain('• web #7');
    expect(posts).toEqual([]);
  });
});
