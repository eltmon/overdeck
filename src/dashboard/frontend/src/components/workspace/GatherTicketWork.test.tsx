/** PAN-6979 W5: the gather panel — search, one pick per project, dry run first, refusals verbatim. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GatherTicketWork, matchedText, type TicketWorkResult } from './GatherTicketWork';
import type { MemberChangesRow } from '../issue-detail/MemberChanges';

const RESULT: TicketWorkResult = {
  key: 'ABC-123',
  home: { projectKey: 'api' },
  projects: [
    {
      projectKey: 'web', repoKey: 'web', forge: 'github', repository: 'acme/web', truncated: false, branchesWithoutPr: [],
      prs: [
        { number: 1288, url: 'https://github.com/acme/web/pull/1288', title: 'Apple Pay button', state: 'open', headRef: 'eb/ABC-123-payment-sheet', baseRef: 'main', matchedBy: ['branch', 'body'] },
        { number: 1290, url: 'https://github.com/acme/web/pull/1290', title: 'Follow-up', state: 'open', headRef: 'ABC-123-follow-up', baseRef: 'main', matchedBy: ['title'] },
      ],
    },
    { projectKey: 'deploy', repoKey: 'deploy', forge: 'github', repository: 'acme/deploy', truncated: false, branchesWithoutPr: ['ABC-123-secrets-wip'], prs: [
      { number: 77, url: 'https://github.com/acme/deploy/pull/77', title: 'Merchant secrets', state: 'merged', headRef: 'ABC-123-applepay-secrets', baseRef: 'main', matchedBy: ['branch', 'commit'] },
    ] },
    { projectKey: 'billing', repoKey: 'billing', forge: 'gitlab', repository: 'acme/billing', truncated: false, branchesWithoutPr: [], prs: [], error: 'gitlab token expired' },
  ],
};

const HOME_MEMBER = { key: 'api', isHome: true, branch: 'feature/abc-123', defaultBranch: 'main', targetBranch: 'main', state: 'ready' } as MemberChangesRow;

let fetchMock: ReturnType<typeof vi.fn>;
let adoptResponse: () => Response;
let onClose: ReturnType<typeof vi.fn>;

const posts = () => fetchMock.mock.calls
  .filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
  .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { dryRun: boolean; picks: unknown });

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['registered-projects'], [{ key: 'api' }, { key: 'web' }, { key: 'deploy' }, { key: 'billing' }]);
  return render(<QueryClientProvider client={client}><GatherTicketWork issueId="ABC-123" members={[HOME_MEMBER]} onClose={onClose} /></QueryClientProvider>);
}

beforeEach(() => {
  onClose = vi.fn();
  adoptResponse = () => Response.json({ issueId: 'ABC-123', home: 'api', dryRun: true, steps: [], members: [{ key: 'web', branch: 'eb/ABC-123-payment-sheet', targetBranch: 'main', pr: { number: 1288, url: '', state: 'open' }, state: 'planned' }] });
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/tickets/ABC-123/work') return Response.json(RESULT);
    if (url === '/api/issues/ABC-123/members' && init?.method === 'POST') return adoptResponse();
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('GatherTicketWork (PAN-6979 W5)', () => {
  it('selects nothing on a fresh search and lists branches without a PR and per-project errors', async () => {
    renderPanel();
    await screen.findByTestId('gather-results');
    expect(screen.getAllByRole('checkbox').filter((box) => (box as HTMLInputElement).checked)).toEqual([]);
    expect(screen.getByText('ABC-123-secrets-wip')).toBeInTheDocument();
    expect(screen.getByText('Could not search billing: gitlab token expired')).toBeInTheDocument();
    expect(screen.getByText('Matched on branch name, PR body')).toBeInTheDocument();
  });

  it('allows one pick per project: picking one PR disables the other in that project', async () => {
    renderPanel();
    fireEvent.click(await screen.findByTestId('gather-pick-web-1288'));
    expect(screen.getByTestId('gather-pick-web-1288')).toBeChecked();
    expect(screen.getByTestId('gather-pick-web-1290')).toBeDisabled();
    expect(screen.getByTestId('gather-pick-deploy-77')).not.toBeDisabled();
  });

  it('locks the picks while the dry run is pending, and Confirm sends exactly the planned picks', async () => {
    let answer: (response: Response) => void = () => undefined;
    adoptResponse = () => undefined as unknown as Response;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/tickets/ABC-123/work') return Response.json(RESULT);
      if (url === '/api/issues/ABC-123/members' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { dryRun: boolean };
        if (body.dryRun) return new Promise<Response>((resolve) => { answer = resolve; });
        return Response.json({ issueId: 'ABC-123', home: 'api', dryRun: false, steps: [], members: [] });
      }
      return Response.json({});
    });
    renderPanel();
    fireEvent.click(await screen.findByTestId('gather-pick-web-1288'));
    fireEvent.click(screen.getByTestId('gather-attach'));
    // While the dry run is pending, no pick or search can change what it was asked about.
    await waitFor(() => expect(screen.getByTestId('gather-pick-deploy-77')).toBeDisabled());
    expect(screen.getByTestId('gather-pick-web-1288')).toBeDisabled();
    expect(screen.getByTestId('gather-key')).toBeDisabled();
    fireEvent.click(screen.getByTestId('gather-pick-deploy-77'));
    answer(Response.json({ issueId: 'ABC-123', home: 'api', dryRun: true, steps: [], members: [{ key: 'web', branch: 'eb/ABC-123-payment-sheet', targetBranch: 'main', pr: { number: 1288, url: '', state: 'open' }, state: 'planned' }] }));
    await screen.findByTestId('gather-plan');
    fireEvent.click(screen.getByTestId('gather-confirm'));
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1]).toEqual({ intent: 'adopt', picks: [{ project: 'web', pr: 1288 }], dryRun: false });
  });

  it('says when a project search returned only part of its matches', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => (
      String(input) === '/api/tickets/ABC-123/work'
        ? Response.json({ ...RESULT, projects: RESULT.projects.map((project) => (project.projectKey === 'web' ? { ...project, truncated: true } : project)) })
        : Response.json({})
    ));
    renderPanel();
    expect(await screen.findByTestId('gather-truncated')).toHaveTextContent('only part of the matches for web');
  });

  it('does not close, and so selects no tab, when the operator left the panel before the answer came', async () => {
    const answer = fetchMock.getMockImplementation()!;
    const said = vi.spyOn(toast, 'success');
    let attached = () => {};
    const held = new Promise<void>((resolve) => { attached = resolve; });
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await answer(input, init);
      if (init?.method === 'POST' && String(init.body).includes('"dryRun":false')) await held;
      return response;
    });
    const { unmount } = renderPanel();
    fireEvent.click(await screen.findByTestId('gather-pick-web-1288'));
    fireEvent.click(screen.getByTestId('gather-attach'));
    await screen.findByTestId('gather-plan');
    fireEvent.click(screen.getByTestId('gather-confirm'));
    await waitFor(() => expect(posts()).toHaveLength(2));
    unmount();
    attached();
    await waitFor(() => expect(said).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
  });

  it('sends only a dry run on Attach and the real POST only after the second confirmation', async () => {
    renderPanel();
    fireEvent.click(await screen.findByTestId('gather-pick-web-1288'));
    fireEvent.click(screen.getByTestId('gather-attach'));
    await screen.findByTestId('gather-plan');
    expect(posts()).toEqual([{ intent: 'adopt', picks: [{ project: 'web', pr: 1288 }], dryRun: true }]);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('gather-confirm'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(posts()).toEqual([
      { intent: 'adopt', picks: [{ project: 'web', pr: 1288 }], dryRun: true },
      { intent: 'adopt', picks: [{ project: 'web', pr: 1288 }], dryRun: false },
    ]);
  });

  it('shows a 409 refusal message verbatim', async () => {
    const message = "ABC-123's home project api has no PR picked. Overdeck needs the home to deliver a PR: pick the home's PR, or open one in api first.";
    adoptResponse = () => Response.json({ error: message }, { status: 409 });
    renderPanel();
    fireEvent.click(await screen.findByTestId('gather-pick-deploy-77'));
    fireEvent.click(screen.getByTestId('gather-attach'));
    expect(await screen.findByTestId('gather-error')).toHaveTextContent(message);
    expect(screen.queryByTestId('gather-plan')).toBeNull();
  });
});

describe('matchedText', () => {
  it('names each matched field', () => {
    expect(matchedText(['branch', 'title', 'commit'])).toBe('Matched on branch name, PR title, commit message');
  });
});
