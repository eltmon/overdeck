/** PAN-8029: the tab "Repositories": each member's states as text, the merge status, the epics and the facts. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../lib/store';
import type { Issue } from '../../types';
import { preview, pullRequest, summary, wait } from '../epics/__tests__/epicFixtures';
import type { MemberChangesRow } from './MemberChanges';
import { RepositoriesTab } from './RepositoriesTab';

vi.mock('../diff/PatchFiles', () => ({ PatchFiles: ({ patch }: { patch?: string }) => <pre data-testid="patch-files">{patch}</pre> }));

const HOME = '/w/api/workspaces/feature-abc-123';

function member(key: string, overrides: Partial<MemberChangesRow> = {}): MemberChangesRow {
  return {
    key,
    isHome: false,
    branch: `ABC-123-${key}`,
    defaultBranch: 'main',
    targetBranch: 'main',
    state: 'ready',
    path: `${HOME}/.members/${key}/feature-abc-123`,
    repo: `/repos/${key}`,
    comparison: { base: 'b', head: 'h', files: 3, additions: 40, deletions: 2 },
    blockers: [],
    ...overrides,
  };
}

const MEMBERS = {
  issueId: 'ABC-123',
  home: 'api',
  landedCount: 0,
  requiredCount: 3,
  blockers: [],
  members: [
    member('api', { isHome: true, branch: 'feature/abc-123', path: HOME, pr: { url: 'https://github.com/acme/api/pull/412', number: '412', state: 'open', checks: 'failing', review: 'review-requested', mergeable: false }, blockers: [{ kind: 'pr-checks', message: 'api PR checks are failing' }] }),
    member('web', { adopted: true, pr: { url: 'https://github.com/acme/web/pull/1288', number: '1288', state: 'open', checks: 'passing', review: 'approved', mergeable: true } }),
    member('deploy', { adopted: true, pr: { url: 'https://github.com/acme/deploy/pull/77', number: '77', state: 'open', checks: 'pending', review: 'none', mergeable: null } }),
  ],
};

let fetchMock: ReturnType<typeof vi.fn>;

function renderTab() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onOpenTab = vi.fn();
  render(<QueryClientProvider client={client}><RepositoriesTab issueId="ABC-123" onOpenTab={onOpenTab} /></QueryClientProvider>);
  return { onOpenTab };
}

beforeEach(() => {
  useDashboardStore.setState({
    issuesRaw: [{ id: 'ABC-123', identifier: 'ABC-123', title: 'Apple Pay at checkout', status: 'In Progress', priority: 2, labels: [], url: 'https://acme.atlassian.net/browse/ABC-123', source: 'jira', createdAt: '', updatedAt: '' } as Issue],
    derivedIssueStateByIssueId: {},
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/issues/ABC-123/members') return Response.json(MEMBERS);
    if (url === '/api/issues/ABC-123/costs') return Response.json({ issueId: 'ABC-123', totalCost: 18.42, totalTokens: 0, sessions: [], byModel: {}, conversations: [] });
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('RepositoriesTab', () => {
  it('shows every member PR state, checks, review and mergeable text', async () => {
    renderTab();
    await screen.findByTestId('ticket-repo-row-api');
    expect(screen.getByTestId('ticket-repo-checks-api')).toHaveTextContent('Checks failing');
    expect(screen.getByTestId('ticket-repo-review-api')).toHaveTextContent('Needs review');
    expect(screen.getByTestId('ticket-repo-merge-api')).toHaveTextContent('Blocked by checks');
    expect(screen.getByTestId('ticket-repo-merge-api')).toHaveTextContent('Not mergeable');
    expect(screen.getByTestId('ticket-repo-checks-web')).toHaveTextContent('Checks passing');
    expect(screen.getByTestId('ticket-repo-review-web')).toHaveTextContent('Approved');
    expect(screen.getByTestId('ticket-repo-merge-web')).toHaveTextContent('Ready to merge');
    expect(screen.getByTestId('ticket-repo-merge-web')).toHaveTextContent('Mergeable');
    expect(screen.getByTestId('ticket-repo-checks-deploy')).toHaveTextContent('Checks running');
    expect(screen.getByTestId('ticket-repo-review-deploy')).toHaveTextContent('No review yet');
    expect(within(screen.getByTestId('ticket-repo-row-web')).getByText('Gathered from an existing PR · branch kept as is')).toBeInTheDocument();
    // The home is first, whatever the order of the answer.
    expect(screen.getAllByTestId(/^ticket-repo-row-/).map((row) => row.dataset.testid)).toEqual(['ticket-repo-row-api', 'ticket-repo-row-web', 'ticket-repo-row-deploy']);
  });

  it('names the epics that it is part of, and shows what its open PRs wait for beside the Merge link (PAN-7139)', async () => {
    // A stored address is lower case; the member's own is not.
    const web = { ...MEMBERS.members[1]!, pr: { ...MEMBERS.members[1]!.pr!, url: 'https://github.com/Acme/Web/pull/1288' } };
    const deploy = { ...MEMBERS.members[2]!, pr: { ...MEMBERS.members[2]!.pr!, state: 'merged' as const } };
    const from = pullRequest('web', 1288);
    const gate = wait(from, preview('gate', 9), { id: 41 });
    const epics = [
      summary('FERRY-200', { ticketKeys: ['abc-123'], waits: [gate, wait(from, preview('gate', 9), { id: 42 }), wait(pullRequest('deploy', 77), preview('gate', 9), { id: 43 })] }),
      summary('FERRY-300', { ticketKeys: ['ABC-1'], waits: [wait(from, preview('gate', 9), { id: 44 }), wait(from, preview('gate', 10), { id: 45, until: 'deployed', done: true, status: 'deployed', statusText: 'Deployed' })] }),
      summary('FERRY-400', { ticketKeys: null }),
    ];
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/epics') return Response.json({ epics });
      if (String(input) === '/api/issues/ABC-123/members') return Response.json({ ...MEMBERS, members: [MEMBERS.members[0], web, deploy] });
      return answer(input);
    });
    renderTab();

    expect(await screen.findByTestId('ticket-epics')).toHaveTextContent(/^Part of FERRY-200$/);
    const row = await screen.findByTestId('ticket-repo-row-web');
    expect(within(row).getAllByTestId(/^ticket-repo-wait-/).map((line) => line.textContent)).toEqual([
      'Waits for gate #9 to be merged. Still open. Change it on FERRY-200.', 'Waited for gate #10 to be deployed. Deployed. Change it on FERRY-300.',
    ]);
    expect(within(row).getByRole('link', { name: /Merge on GitHub/ })).toHaveAttribute('href', 'https://github.com/Acme/Web/pull/1288');
    expect(screen.queryByTestId('ticket-repo-wait-43')).toBeNull();
    fireEvent.click(within(screen.getByTestId('ticket-epics')).getByRole('button'));
    expect(window.location.pathname).toBe('/epics/FERRY-200');
    window.history.replaceState(null, '', '/');
  });

  it("shows 'Mergeability unknown' for a member whose mergeable is null", async () => {
    renderTab();
    expect(await screen.findByTestId('ticket-repo-merge-deploy')).toHaveTextContent('Mergeability unknown');
  });

  it('puts the failing-checks blocker with View checks and the ready PR with the one primary Merge on GitHub action in the merge panel', async () => {
    renderTab();
    const panel = await screen.findByTestId('ticket-merge-status');
    expect(within(panel).getByTestId('ticket-merge-summary')).toHaveTextContent('0 of 3 PRs merged');
    expect(within(panel).getByRole('link', { name: /View checks/ })).toHaveAttribute('href', 'https://github.com/acme/api/pull/412/checks');
    expect(within(panel).getByRole('link', { name: /Merge on GitHub/ })).toHaveAttribute('href', 'https://github.com/acme/web/pull/1288');
    expect(within(panel).queryByRole('link', { name: /Ask the agent/ })).toBeNull();
  });

  it('shows all PRs merged beside the Jira status for a gathered ticket, and never says Overdeck closes it', async () => {
    const merged = { state: 'merged', checks: 'passing', review: 'approved', mergeable: null } as const;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/issues/ABC-123/members') {
        return Response.json({ ...MEMBERS, landedCount: 3, members: MEMBERS.members.map((row) => ({ ...row, blockers: [], pr: { ...row.pr!, ...merged } })) });
      }
      return Response.json({});
    });
    renderTab();
    await waitFor(() => expect(screen.getByTestId('ticket-merge-summary')).toHaveTextContent('All 3 PRs merged.'));
    expect(screen.getByTestId('ticket-tracker-status')).toHaveTextContent('Jira status: In Progress');
    expect(screen.getByTestId('ticket-merge-footnote')).toHaveTextContent("Overdeck does not close ABC-123: Jira's own workflow moves it.");
  });

  // PAN-7108 review blocker 2 (case A): a merged, open ticket's own status field
  // is Overdeck's "Verifying" projection, not the tracker's real one — the panel
  // must read rawTrackerState instead, or it states a status Jira never had.
  it("shows the tracker's own status, not Overdeck's Verifying projection, for a merged kept ticket", async () => {
    useDashboardStore.setState({
      issuesRaw: [{ id: 'ABC-123', identifier: 'ABC-123', title: 'Apple Pay at checkout', status: 'Verifying', rawTrackerState: 'QA', priority: 2, labels: [], url: 'https://acme.atlassian.net/browse/ABC-123', source: 'jira', createdAt: '', updatedAt: '' } as Issue],
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    const merged = { state: 'merged', checks: 'passing', review: 'approved', mergeable: null } as const;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/issues/ABC-123/members') {
        return Response.json({ ...MEMBERS, landedCount: 3, members: MEMBERS.members.map((row) => ({ ...row, blockers: [], pr: { ...row.pr!, ...merged } })) });
      }
      return Response.json({});
    });
    renderTab();
    await waitFor(() => expect(screen.getByTestId('ticket-merge-summary')).toHaveTextContent('All 3 PRs merged.'));
    expect(screen.getByTestId('ticket-tracker-status')).toHaveTextContent('Jira status: QA');
  });

  // Review follow-up: a polled Linear row carries no rawTrackerState at all
  // (status IS its real name, until computeIssues overwrites it with
  // "Verifying" for a merged, open ticket) — derived.ticket.status must win.
  it("shows the tracker's own status from derived.ticket for a merged Linear ticket with no rawTrackerState", async () => {
    useDashboardStore.setState({
      issuesRaw: [{ id: 'ABC-123', identifier: 'ABC-123', title: 'Apple Pay at checkout', status: 'Verifying', priority: 2, labels: [], url: 'https://linear.app/acme/issue/ABC-123', source: 'linear', createdAt: '', updatedAt: '' } as Issue],
      derivedIssueStateByIssueId: { 'ABC-123': { issueId: 'ABC-123', state: 'merged', ticket: { tracker: 'linear', status: 'QA', closedOut: false } } },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    const merged = { state: 'merged', checks: 'passing', review: 'approved', mergeable: null } as const;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/issues/ABC-123/members') {
        return Response.json({ ...MEMBERS, landedCount: 3, members: MEMBERS.members.map((row) => ({ ...row, blockers: [], pr: { ...row.pr!, ...merged } })) });
      }
      return Response.json({});
    });
    renderTab();
    await waitFor(() => expect(screen.getByTestId('ticket-merge-summary')).toHaveTextContent('All 3 PRs merged.'));
    expect(screen.getByTestId('ticket-tracker-status')).toHaveTextContent('Linear status: QA');
  });

  it('says the repositories could not be read when the members read fails, instead of showing an ordinary ticket', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/issues/ABC-123/members') return Response.json({ error: 'membership record is corrupt' }, { status: 409 });
      return Response.json({});
    });
    renderTab();
    expect(await screen.findByTestId('ticket-members-error')).toHaveTextContent("could not read ABC-123's repositories");
    expect(screen.queryByTestId('ticket-repo-table')).toBeNull();
    expect(screen.queryByTestId('ticket-merge-status')).toBeNull();
  });

  it('shows the ticket facts with the cost in the money column', async () => {
    renderTab();
    await waitFor(() => expect(screen.getByTestId('ticket-workspace-cost')).toHaveTextContent('18.42'));
    expect(screen.getByText('Jira status')).toBeInTheDocument();
  });

  it('shows the diff of a changed file in place', async () => {
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!url.startsWith('/api/diffs/compare')) return answer(input);
      return Response.json(url.includes('file=') ? { diff: 'diff --git a/src/pay.ts b/src/pay.ts' } : { files: [{ path: 'src/pay.ts', additions: 4, deletions: 1 }] });
    });
    renderTab();
    const row = await screen.findByTestId('ticket-repo-row-web');
    fireEvent.click(within(row).getByRole('button', { name: '3 files changed' }));
    fireEvent.click(await within(row).findByRole('button', { name: /src\/pay\.ts/ }));
    expect(await within(row).findByTestId('patch-files')).toHaveTextContent('diff --git a/src/pay.ts');
  });

  it('opens the gather panel through the tab value, and the picker in place', async () => {
    const { onOpenTab } = renderTab();
    fireEvent.click(await screen.findByTestId('ticket-gather-prs'));
    expect(onOpenTab).toHaveBeenCalledExactlyOnceWith('gather');
    fireEvent.click(screen.getByTestId('ticket-add-repository'));
    expect(screen.getByTestId('ticket-add-repository-panel')).toBeInTheDocument();
  });

  it('offers the same two actions while no repository has a pull request', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => Response.json(
      String(input) === '/api/issues/ABC-123/members' ? { ...MEMBERS, members: [member('api', { isHome: true }), member('web')], requiredCount: 2 } : {},
    ));
    const { onOpenTab } = renderTab();
    const empty = await screen.findByTestId('ticket-workspace-empty');
    expect(empty).toHaveTextContent('ABC-123 has 2 repositories so far.');
    expect(screen.queryByTestId('ticket-merge-status')).toBeNull();
    fireEvent.click(within(empty).getByTestId('ticket-empty-gather'));
    expect(onOpenTab).toHaveBeenCalledExactlyOnceWith('gather');
  });
});
