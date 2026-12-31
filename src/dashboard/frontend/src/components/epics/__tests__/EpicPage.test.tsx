/** The epic page (PAN-7139): its groups, its one primary button, its polling and what it says when a read fails. */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';

import { registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore } from '../../../lib/store';
import { conversation, epicOf, item, lastToast, loose, mergedPr, preview, pullRequest, readyPr, renderEpicPage, stubServer, ticket, wait } from './epicFixtures';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

const primaryButtons = () => document.querySelectorAll('.bg-primary');

beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
afterEach(() => {
  cleanup();
  vi.mocked(toast).mockClear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

function everyState() {
  const waiting = readyPr('web', 6);
  waiting.waits = [wait(waiting, preview('api', 9))];
  return epicOf([
    ticket('F-1', 'finished'), ticket('F-2', 'not-started', { optional: { id: 5 } }), ticket('F-3', 'merged-not-finished', { pullRequests: [mergedPr('api', 3)] }),
    ticket('F-4', 'in-progress', { pullRequests: [pullRequest('web', 41, { isDraft: true }), pullRequest('api', 42), mergedPr('docs', 43)] }),
    ticket('F-5', 'finished', { stateText: 'Replaced by F-4', replaced: { id: 6, by: 'F-4' } }),
    ticket('F-6', 'blocked', { pullRequests: [waiting] }), ticket('F-7', 'needs-you', { pullRequests: [readyPr('web', 7)], pullRequestsIncomplete: true }),
  ], { attached: [loose(9, pullRequest('docs', 58, { title: 'Raise the limit' }), 'in-progress')] });
}

describe('EpicPage', () => {
  it('shows the header, the groups in order, and one line per pull request', async () => {
    stubServer(everyState(), { costs: [{ issueId: 'FERRY-200', totalCost: 40 }, { issueId: 'F-4', totalCost: 1.7 }, { issueId: 'OTHER-1', totalCost: 9 }] });
    renderEpicPage();

    expect(await screen.findByRole('heading', { level: 1, name: 'Group bookings for ferries' })).toBeInTheDocument();
    expect(screen.getByTestId('epic-page')).toHaveTextContent('FERRY-200 · Epic in Jira · In progress');
    expect(screen.getByTestId('epic-counts')).toHaveTextContent('7 tickets · 3 repositories · 0 conversations');
    expect(screen.getByRole('link', { name: 'Open in Jira' })).toHaveAttribute('href', 'https://tracker.test/browse/FERRY-200');
    expect(screen.getAllByTestId(/^epic-group-/).map((group) => within(group).getByRole('heading', { level: 3 }).textContent)).toEqual([
      'Waiting for you 1', 'Blocked 1', 'In progress 2', 'Merged, not finished 1', 'Not started 1', 'Finished2F-1, F-5 (replaced)',
    ]);
    expect(within(screen.getByTestId('epic-row-F-4')).getAllByTestId(/^epic-pr-/).map((line) => line.textContent)).toEqual([
      'web #41Draft · No review yet · checks passingWaits for…', 'api #42No review yet · checks passingWaits for…', 'docs #43Merged',
    ]);
    expect(screen.getByTestId('epic-row-F-2')).toHaveTextContent('Optional');
    expect(screen.getByTestId('epic-row-F-2')).toHaveTextContent('No pull request yet');
    expect(screen.getByTestId('epic-row-F-7')).toHaveTextContent('One of its repositories could not be read.');
    expect(screen.getByTestId('epic-row-docs #58')).toHaveTextContent('Raise the limitNo ticket');
    expect(screen.getByTestId('epic-progress')).toHaveTextContent('1 of 5 needed tickets finished. 1 more is merged but not finished in Jira. Optional and replaced tickets don\'t count.');
    expect(screen.getByTestId('epic-meter').children).toHaveLength(5);
    await waitFor(() => expect(screen.getByTestId('epic-cost')).toHaveTextContent('$41.70'));
  });

  it('says the word of the table for a ticket that Overdeck has a state for, and the tracker status for another (PAN-8028)', async () => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'F-1': { issueId: 'F-1', state: 'changes-requested' } } } as Parameters<typeof useDashboardStore.setState>[0]);
    stubServer(epicOf([ticket('F-1', 'in-progress', { stateText: 'In QA in Jira' }), ticket('F-2', 'in-progress', { stateText: 'In QA in Jira' })]));
    renderEpicPage();
    expect(await screen.findByTestId('epic-row-F-1')).toHaveTextContent('Changes requested');
    expect(screen.getByTestId('epic-row-F-1')).not.toHaveTextContent('In QA');
    expect(screen.getByTestId('epic-row-F-2')).toHaveTextContent('In QA in Jira');
    // "Open next" reads the same words.
    expect(screen.getByTestId('epic-next')).toHaveTextContent('F-1: Changes requested.');
    act(() => useDashboardStore.setState({ derivedIssueStateByIssueId: {} }));
  });

  it('keeps Finished closed with its keys, and opens it', async () => {
    stubServer(everyState());
    renderEpicPage();
    const toggle = await screen.findByRole('button', { name: /^Finished/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('epic-row-F-1')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByTestId('epic-row-F-5')).toHaveTextContent('Replaced by F-4');
  });

  it('has one primary button, and offers Merge also on a blocked ticket', async () => {
    stubServer(everyState());
    renderEpicPage();
    expect(await screen.findByRole('link', { name: 'Merge on GitHub' })).toHaveClass('bg-primary');
    expect(primaryButtons()).toHaveLength(1);
    const merge = within(screen.getByTestId('epic-row-F-6')).getByRole('link', { name: 'Merge web #6 on GitHub' });
    expect(merge).toHaveAttribute('href', 'https://github.com/acme/web/pull/6');
    expect(within(screen.getByTestId('epic-row-F-4')).queryByRole('link', { name: /^Merge/ })).toBeNull();
  });

  it.each([
    ['fix', epicOf([ticket('F-1', 'needs-you', { pullRequests: [pullRequest('web', 1, { checks: 'failing' })] })]), 'Fix the checks of web #1', 1],
    ['ticket', epicOf([ticket('F-1', 'needs-you', { stateText: 'Work not started' })]), 'F-1: Work not started', 1],
    ['finished', epicOf([ticket('F-1', 'finished')], { finished: true }), 'This epic is finished', 0],
    ['work-finished', epicOf([ticket('F-1', 'finished')]), 'All needed work is finished', 1],
    ['nothing', epicOf([ticket('F-1', 'not-started')]), 'Nothing needs you now', 0],
  ])('shows the step "%s" of Open next with at most one primary button', async (kind, epic, title, buttons) => {
    stubServer(epic);
    renderEpicPage();
    expect(await screen.findByRole('heading', { level: 2, name: title })).toBeInTheDocument();
    expect(screen.getByTestId('epic-next')).toHaveAttribute('data-kind', kind);
    expect(primaryButtons()).toHaveLength(buttons);
  });

  it('shows a conversation whose question only the pending-input feed reports under Waiting for you', async () => {
    stubServer(epicOf([ticket('F-1', 'not-started')]), {
      conversations: [conversation('load', { issueId: 'F-1', title: 'Check the load' })],
      pendingInput: [{ name: 'load', pendingPaneChoice: { question: 'Continue?', options: [{ number: 1, label: 'Yes' }] } }],
    });
    renderEpicPage();
    const row = await screen.findByTestId('epic-asks-load');
    expect(screen.getByTestId('epic-group-you')).toContainElement(row);
    expect(row).toHaveTextContent('Check the loadConversationNeeds your inputOpen');
    expect(screen.getByRole('heading', { level: 2, name: 'Answer "Check the load"' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open conversation' }));
    expect(window.location.pathname).toBe('/conv/load');
  });

  it('opens a ticket in the drawer, and one that no project here owns on its tracker (PAN-8027)', async () => {
    const unregister = registerDrawerHost();
    const { pathname } = window.location;
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    stubServer(epicOf([ticket('F-1', 'not-started'), ticket('F-2', 'not-started'), ticket('acme/x#3', 'not-started', { projectKey: null })]), {
      registry: [{ id: 'ws-1', kind: 'issue', issueId: 'F-1', isArchived: false }],
    });
    renderEpicPage();
    for (const key of ['F-2', 'F-1']) {
      const link = await screen.findByRole('link', { name: new RegExp(`^${key}`) });
      expect(link).toHaveAttribute('href', `/issues/${key}`);
      fireEvent.click(link);
      expect(useDashboardStore.getState().drawer.issueId).toBe(key);
      expect(window.location.pathname).toBe(pathname);
      act(() => useDashboardStore.getState().closeIssue());
    }
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'Open F-1 on its tracker' })).toHaveAttribute('href', 'https://tracker.test/browse/F-1');
    const elsewhere = screen.getByRole('link', { name: /^acme\/x#3/ });
    expect(elsewhere).toHaveAttribute('href', 'https://tracker.test/browse/acme/x#3');
    expect(elsewhere).toHaveAttribute('target', '_blank');
    expect(elsewhere).toHaveAttribute('rel', 'noopener noreferrer');
    fireEvent.click(elsewhere);
    expect(useDashboardStore.getState().drawer.issueId).toBeNull();
    open.mockRestore();
    unregister();
  });

  it('keeps the epic in Workspaces, and takes it out with Undo', async () => {
    const server = stubServer(epicOf([]));
    server.onWrite = ({ method }) => {
      server.epic = epicOf([], { kept: method === 'POST' ? { id: 7 } : null });
      return Response.json(method === 'POST' ? { item: item(7), created: true, pullRequest: null } : { removed: item(7) });
    };
    renderEpicPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Keep in Workspaces' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from Workspaces' }));
    await screen.findByRole('button', { name: 'Keep in Workspaces' });
    act(() => lastToast(vi.mocked(toast)).undo!());
    await screen.findByRole('button', { name: 'Remove from Workspaces' });
    expect(server.writes.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['POST', '/api/epics/FERRY-200/items', { kind: 'kept' }], ['DELETE', '/api/epics/FERRY-200/items/7', undefined], ['POST', '/api/epics/FERRY-200/items', { kind: 'kept' }],
    ]);
  });

  it('reads every 3 s while the search runs and every 30 s after it', async () => {
    const running = { state: 'running' as const, done: 3, total: 12, errors: [], unsupportedKeys: [] };
    const server = stubServer(epicOf([ticket('F-1', 'not-started')], { prSearch: running }));
    renderEpicPage();
    expect(await screen.findByText('Looking for pull requests, 3 of 12 repositories')).toBeInTheDocument();
    expect(screen.getByTestId('epic-row-F-1')).toBeInTheDocument();
    server.epic = epicOf([ticket('F-1', 'not-started')], {
      prSearch: { ...running, state: 'done', done: 12, errors: [{ repository: 'acme/api', message: 'timed out' }, { repository: 'acme/web', message: 'HTTP 502' }] },
    });
    await act(() => vi.advanceTimersByTimeAsync(3_100));
    expect(server.reads).toHaveLength(2);
    expect(screen.getByTestId('epic-search')).toHaveTextContent('Could not search 2 repositories: acme/api, acme/web. Try again');
    await act(() => vi.advanceTimersByTimeAsync(28_000));
    expect(server.reads).toHaveLength(2);
    await act(() => vi.advanceTimersByTimeAsync(2_500));
    expect(server.reads).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(server.reads.at(-1)).toBe('/api/epics/FERRY-200?refresh=1'));
  });

  it('names keys that it cannot search for', async () => {
    stubServer(epicOf([], { prSearch: { state: 'done', done: 0, total: 0, errors: [], unsupportedKeys: ['US1', 'US2', 'US3', 'US4', 'US5', 'US6', 'US7'] } }));
    renderEpicPage();
    expect(await screen.findByText('Overdeck cannot search for US1, US2, US3, US4, US5 and 2 more.')).toBeInTheDocument();
  });

  it('says why there are no tickets, without a meter, and still offers Attach', async () => {
    const server = stubServer(epicOf([]));
    const first = renderEpicPage();
    expect(await screen.findByText('Jira has no tickets under FERRY-200.')).toBeInTheDocument();
    expect(screen.queryByTestId('epic-meter')).toBeNull();
    expect(screen.getByRole('button', { name: 'Attach pull request…' })).toBeInTheDocument();
    first.unmount();
    server.epic = epicOf('unsupported', { title: null, url: null, trackerStatus: null });
    renderEpicPage();
    expect(await screen.findByText('Overdeck cannot list the tickets of a GitLab issue. Attach its pull requests and conversations here.')).toBeInTheDocument();
    expect(screen.getByTestId('epic-counts')).toHaveTextContent(/^0 repositories · 0 conversations$/);
    expect(screen.getByRole('button', { name: 'Attach pull request…' })).toBeInTheDocument();
  });

  it('keeps the last good answer with its time when the tracker cannot be read', async () => {
    const lastGood = epicOf([ticket('F-1', 'not-started')], { stale: true, staleReason: 'HTTP 503.', readAt: new Date(2026, 0, 2, 14, 32).toISOString() });
    const server = stubServer(lastGood, { epicResponse: () => Response.json({ error: 'HTTP 503.', lastGood }, { status: 502 }) });
    renderEpicPage();
    expect(await screen.findByTestId('epic-stale')).toHaveTextContent(/^Jira could not be read: HTTP 503\. This is the answer of .*14:32\. Try again$/);
    expect(screen.getByTestId('epic-row-F-1')).toBeInTheDocument();
    server.epicResponse = null;
    server.epic = epicOf([ticket('F-1', 'finished')]);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByTestId('epic-stale')).toBeNull());
  });

  it('keeps what it shows when a later read fails', async () => {
    const server = stubServer(epicOf([ticket('F-1', 'not-started')]));
    renderEpicPage();
    await screen.findByTestId('epic-row-F-1');
    server.epicResponse = () => Response.json({ error: 'The dashboard is restarting' }, { status: 503 });
    await act(() => vi.advanceTimersByTimeAsync(30_500));
    expect(screen.getByTestId('epic-stale')).toHaveTextContent('FERRY-200 could not be read: The dashboard is restarting. This is the answer of');
    expect(screen.getByTestId('epic-row-F-1')).toBeInTheDocument();
  });

  it('shows the server\'s message and a way back for a key that no project owns', async () => {
    stubServer(epicOf([]), { epicResponse: () => Response.json({ error: 'No registered project owns the prefix FERRY' }, { status: 404 }) });
    const { onOpenAllWorkspaces } = renderEpicPage();
    expect(screen.getByText('Reading FERRY-200…')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('No registered project owns the prefix FERRY');
    fireEvent.click(screen.getByRole('button', { name: 'All workspaces' }));
    expect(onOpenAllWorkspaces).toHaveBeenCalledTimes(1);
  });
});
