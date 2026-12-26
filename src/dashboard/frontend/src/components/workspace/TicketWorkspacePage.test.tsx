/**
 * PAN-6979 W4: the ticket workspace page — every member PR's state, checks,
 * review and mergeability as text, the merge-status panel, and linked-machine
 * conversations shown read-only.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../lib/store';
import type { Issue } from '../../types';
import { preview, pullRequest, summary, wait } from '../epics/__tests__/epicFixtures';
import { TicketWorkspacePage } from './TicketWorkspacePage';
import { attentionRows, memberMergeState, mergeabilityText, mergeFootnote, trackerOwnsStatus } from './ticketWorkspaceText';
import type { MemberChangesRow } from '../issue-detail/MemberChanges';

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

const CONVERSATIONS = [
  { id: 1, name: 'conv-local', tmuxSession: 'conv-local', status: 'active', cwd: `${HOME}/.members/web/feature-abc-123/src`, issueId: null, createdAt: '2026-12-21T10:00:00Z', endedAt: null, lastAttachedAt: null, sessionAlive: true, title: 'Payment sheet', harness: 'codex', model: 'gpt-5.6' },
  { id: 2, name: '@studio-env/20261220-1', tmuxSession: 'x', status: 'active', cwd: '/elsewhere', issueId: 'ABC-123', origin: 'linked', machineLabel: 'studio.local', createdAt: '2026-12-20T10:00:00Z', endedAt: null, lastAttachedAt: null, sessionAlive: false, title: 'Terraform secrets', harness: 'claude-code', model: 'claude-sonnet-5-5' },
];

let fetchMock: ReturnType<typeof vi.fn>;

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TicketWorkspacePage workspace={{ id: 'ws-1', issueId: 'ABC-123', title: 'Apple Pay at checkout' }} onBack={vi.fn()} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  useDashboardStore.setState({
    issuesRaw: [{ id: 'ABC-123', identifier: 'ABC-123', title: 'Apple Pay at checkout', status: 'In Progress', priority: 2, labels: [], url: 'https://acme.atlassian.net/browse/ABC-123', source: 'jira', createdAt: '', updatedAt: '' } as Issue],
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/issues/ABC-123/members') return Response.json(MEMBERS);
    if (url === '/api/conversations') return Response.json(CONVERSATIONS);
    if (url === '/api/issues/ABC-123/costs') return Response.json({ issueId: 'ABC-123', totalCost: 18.42, totalTokens: 0, sessions: [], byModel: {}, conversations: [] });
    if (url.startsWith('/api/conversations/') && url.endsWith('/messages')) return Response.json({ messages: [{ id: 'm1', role: 'user', text: 'Add the secrets', createdAt: '' }] });
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('TicketWorkspacePage (PAN-6979 W4)', () => {
  it('shows every member PR state, checks, review and mergeable text', async () => {
    renderPage();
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
    expect(screen.getByTestId('ticket-workspace-summary')).toHaveTextContent('3 repositories · 0 of 3 PRs merged');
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
    renderPage();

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
    renderPage();
    expect(await screen.findByTestId('ticket-repo-merge-deploy')).toHaveTextContent('Mergeability unknown');
  });

  it('puts the failing-checks blocker with View checks and the ready PR with the one primary Merge on GitHub action in the merge panel', async () => {
    renderPage();
    const panel = await screen.findByTestId('ticket-merge-status');
    expect(within(panel).getByTestId('ticket-merge-summary')).toHaveTextContent('0 of 3 PRs merged');
    expect(within(panel).getByRole('link', { name: /View checks/ })).toHaveAttribute('href', 'https://github.com/acme/api/pull/412/checks');
    expect(within(panel).getByRole('link', { name: /Merge on GitHub/ })).toHaveAttribute('href', 'https://github.com/acme/web/pull/1288');
    expect(within(panel).queryByRole('link', { name: /Ask the agent/ })).toBeNull();
  });

  it('shows a linked-machine conversation read-only, with no write action, and peeks it', async () => {
    renderPage();
    const remote = await screen.findByTestId('ticket-conversation-@studio-env/20261220-1');
    expect(remote).toHaveAttribute('data-read-only', 'true');
    expect(remote).toHaveTextContent('On studio · read only here · Names ABC-123');
    expect(within(remote).queryByRole('button')).toBeNull();
    expect(screen.getByTestId('ticket-conversation-conv-local')).toHaveTextContent('Ran in the web checkout');
    fireEvent.click(remote);
    const peek = await screen.findByTestId('ticket-conversation-peek');
    expect(peek).toHaveTextContent('This conversation runs on studio, a linked machine. You can read it here.');
    await waitFor(() => expect(peek).toHaveTextContent('Add the secrets'));
    expect(within(peek).queryByRole('textbox')).toBeNull();
    expect(within(peek).getByTestId('ticket-conversation-peek-open')).toHaveTextContent('Open on studio');
    expect(document.activeElement).toBe(screen.getByTestId('ticket-conversation-peek-close'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('ticket-conversation-peek')).toBeNull();
  });

  it('shows an ordinary single-repo ticket as its home row, from the workspace branch and the derived PR', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/issues/ABC-123/members') return Response.json({ issueId: 'ABC-123', home: 'api', members: [] });
      if (url === '/api/conversations') return Response.json([]);
      return Response.json({});
    });
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'ABC-123': { issueId: 'ABC-123', state: 'in-review', pr: { url: 'https://github.com/acme/api/pull/9', number: 9, reviewState: 'approved', checks: 'red', mergeable: true } } },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <TicketWorkspacePage workspace={{ id: 'ws-1', issueId: 'ABC-123', title: 'Fix tax', projectId: 'api', branchName: 'feature/abc-123', parentBranch: 'main' }} onBack={vi.fn()} />
      </QueryClientProvider>,
    );
    const row = await screen.findByTestId('ticket-repo-row-api');
    expect(row).toHaveTextContent('feature/abc-123 → main');
    expect(screen.getByTestId('ticket-repo-checks-api')).toHaveTextContent('Checks failing');
    expect(screen.getByTestId('ticket-repo-review-api')).toHaveTextContent('Approved');
    expect(screen.getByTestId('ticket-merge-summary')).toHaveTextContent('0 of 1 PRs merged');
    expect(screen.getByTestId('ticket-workspace-summary')).toHaveTextContent('1 repository · 0 of 1 PRs merged');
    expect(screen.queryByTestId('ticket-workspace-empty')).toBeNull();
    // No comparison for the home-only row: it links to the PR's changes instead of a dead expander.
    expect(screen.getByTestId('ticket-repo-changes-api')).toHaveAttribute('href', 'https://github.com/acme/api/pull/9');
    expect(row).not.toHaveTextContent('Changes unavailable');
  });

  it('shows all PRs merged beside the Jira status for a gathered ticket, and never says Overdeck closes it', async () => {
    const merged = { state: 'merged', checks: 'passing', review: 'approved', mergeable: null } as const;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/issues/ABC-123/members') {
        return Response.json({ ...MEMBERS, landedCount: 3, members: MEMBERS.members.map((row) => ({ ...row, blockers: [], pr: { ...row.pr!, ...merged } })) });
      }
      return Response.json(url === '/api/conversations' ? [] : {});
    });
    renderPage();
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
      return Response.json(url === '/api/conversations' ? [] : {});
    });
    renderPage();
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
      return Response.json(url === '/api/conversations' ? [] : {});
    });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('ticket-merge-summary')).toHaveTextContent('All 3 PRs merged.'));
    expect(screen.getByTestId('ticket-tracker-status')).toHaveTextContent('Linear status: QA');
  });

  it('keeps the close promise only where Overdeck closes the ticket', () => {
    expect(trackerOwnsStatus('jira', [{ adopted: true }])).toBe(true);
    expect(trackerOwnsStatus('linear', [{ adopted: true }])).toBe(true);
    expect(trackerOwnsStatus('rally', [{ adopted: true }])).toBe(true);
    expect(trackerOwnsStatus('jira', [{ adopted: false }, {}])).toBe(false);
    expect(trackerOwnsStatus('github', [{ adopted: true }])).toBe(false);
    expect(mergeFootnote({ issueId: 'PAN-1', tracker: 'GitHub', allMerged: false, ownsStatus: false })).toBe('Each PR merges on its own. Overdeck closes PAN-1 in GitHub when the last one merges.');
    expect(mergeFootnote({ issueId: 'ABC-1', tracker: 'Jira', allMerged: false, ownsStatus: true })).toBe("Each PR merges on its own. Overdeck leaves ABC-1's status to Jira's own workflow.");
    expect(mergeFootnote({ issueId: 'OTC-1', tracker: 'GitHub', allMerged: true, ownsStatus: false, gathered: true })).toBe('OTC-1 is merged, verifying on main. Your team merged these PRs, and Overdeck ran no review or tests on them. Overdeck closes OTC-1 in GitHub after its close-out checks.');
    expect(mergeFootnote({ issueId: 'OTC-1', tracker: 'GitHub', allMerged: false, ownsStatus: false, gathered: true })).toBe('Each PR merges on its own. When the last one merges, OTC-1 moves to merged, verifying on main, and Overdeck closes it after its close-out checks.');
    expect(mergeFootnote({ issueId: 'PAN-1', tracker: 'GitHub', allMerged: true, ownsStatus: false })).toBe('This workspace moved to Finished.');
  });

  it('says the repositories could not be read when the members read fails, instead of showing an ordinary ticket', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/issues/ABC-123/members') return Response.json({ error: 'membership record is corrupt' }, { status: 409 });
      return Response.json(url === '/api/conversations' ? [] : {});
    });
    renderPage();
    expect(await screen.findByTestId('ticket-members-error')).toHaveTextContent("could not read ABC-123's repositories");
    expect(screen.queryByTestId('ticket-repo-table')).toBeNull();
    expect(screen.queryByTestId('ticket-merge-status')).toBeNull();
  });

  it('shows the ticket facts with the cost in the money column', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('ticket-workspace-cost')).toHaveTextContent('18.42'));
    expect(screen.getByText('Jira status')).toBeInTheDocument();
  });
});

describe('ticketWorkspaceText (PAN-6979 W4)', () => {
  it('maps mergeable to its three texts and a merged member to Merged', () => {
    expect([true, false, null].map(mergeabilityText)).toEqual(['Mergeable', 'Not mergeable', 'Mergeability unknown']);
    expect(memberMergeState(member('x', { merge: 'merged' })).text).toBe('Merged');
    expect(memberMergeState(member('x')).text).toBe('No PR yet');
  });

  it('never offers a draft PR for merge, even when approved, green and mergeable', () => {
    const draft = member('web', { pr: { url: 'https://github.com/acme/web/pull/5', number: '5', state: 'open', checks: 'passing', review: 'approved', mergeable: true, isDraft: true } });
    expect(memberMergeState(draft)).toEqual({ kind: 'open', text: 'Draft' });
    expect(attentionRows([draft], []).some((row) => row.action?.label.startsWith('Merge on'))).toBe(false);
  });

  it('gives the primary action to the first ready PR only', () => {
    const ready = (key: string) => member(key, { pr: { url: `https://github.com/acme/${key}/pull/1`, number: '1', state: 'open', checks: 'passing', review: 'approved', mergeable: true } });
    const rows = attentionRows([ready('a'), ready('b')], []);
    expect(rows.map((row) => row.action?.primary)).toEqual([true, false]);
  });
});
