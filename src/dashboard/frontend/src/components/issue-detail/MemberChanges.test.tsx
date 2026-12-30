import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MemberChanges } from './MemberChanges';
import { IssueChangesBody } from './IssueDetailTabBodies';

vi.mock('../diff/PatchFiles', () => ({
  PatchFiles: ({ patch }: { patch?: string }) => <pre data-testid="patch-files">{patch}</pre>,
}));
vi.mock('../Stage/cockpit/ChangedFilesView', () => ({ ChangedFilesView: () => <div data-testid="mock-changed-files-view" /> }));
vi.mock('../factory-metrics', () => ({ ReviewActivityTracker: () => null }));
vi.mock('../issue-view/IssueChecksPanel', () => ({ IssueChecksPanel: () => null }));
vi.mock('../drawer/DrawerArtifactsPanel', () => ({ default: () => null }));
vi.mock('../factory-results', () => ({ AcceptancePanel: () => null }));
vi.mock('../drawer/DrawerSecondaryPanels', () => ({ DrawerPlanPanel: () => null, DrawerActivityPanel: () => null }));
vi.mock('../PrdViewer', () => ({ PrdBody: () => null }));
vi.mock('../Stage/cockpit/HappenedFeed', () => ({ default: () => null }));
vi.mock('../CommandDeck/ZoneCOverviewTabs/ActivityTab', () => ({ ActivityTab: () => null }));
vi.mock('../CommandDeck/ZoneCOverviewTabs/DiscussionsTab', () => ({ DiscussionsTab: () => null }));
vi.mock('../TasksPanel', () => ({ TasksPanel: () => null }));
vi.mock('../deft/DeftScopeView', () => ({ DeftScopeView: () => null }));
vi.mock('../deft/DeftScopeDag', () => ({ DeftScopeDag: () => null }));

const LIBRARY = {
  key: 'library', isHome: false, path: '/ws/.members/library/feature-pan-1', repo: '/p/library',
  branch: 'feature/pan-1', defaultBranch: 'main', targetBranch: 'main', baseSha: 'b1', head: 'aaa111', state: 'ready',
  prUrl: 'https://github.com/acme/library/pull/7',
  comparison: { base: 'origin/main', head: 'aaa111', files: 3, additions: 40, deletions: 2 },
  pr: { url: 'https://github.com/acme/library/pull/7', number: '7', state: 'merged', checks: 'passing' },
  merge: 'merged',
};
const SERVICE = {
  key: 'service', isHome: true, path: '/ws/feature-pan-1', repo: '/p/service',
  branch: 'feature/pan-1', defaultBranch: 'main', targetBranch: 'release', baseSha: 'b2', head: 'bbb222', state: 'ready',
  prUrl: 'https://github.com/acme/service/pull/12',
  comparison: { base: 'origin/release', head: 'bbb222', files: 1, additions: 5, deletions: 1 },
  pr: { url: 'https://github.com/acme/service/pull/12', number: '12', state: 'open', checks: 'pending' },
  merge: 'pending',
  blockers: [{ kind: 'release-wait', message: 'Waiting for library tag v2.4.0' }],
};

function json(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
}

function stubServer(members: unknown[], extra: Record<string, unknown> = {}) {
  const urls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url === '/api/issues/PAN-1/members') {
      return json({ issueId: 'PAN-1', home: 'service', members, ...extra });
    }
    if (url.startsWith('/api/diffs/compare')) {
      const params = new URL(url, 'http://localhost').searchParams;
      if (params.get('file')) return json({ files: [], diff: `diff --git a/${params.get('file')} b/${params.get('file')}` });
      return json({ files: [{ path: 'src/a.ts', additions: 4, deletions: 1 }] });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { urls, compareUrls: () => urls.filter((url) => url.startsWith('/api/diffs/compare')) };
}

function renderWithQuery(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { client, ...render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('MemberChanges', () => {
  it('both PR links open the correct repository', async () => {
    stubServer([LIBRARY, SERVICE]);
    renderWithQuery(<MemberChanges issueId="PAN-1" />);

    const service = await screen.findByTestId('member-column-service');
    const library = screen.getByTestId('member-column-library');
    const columns = screen.getAllByTestId(/^member-column-/);
    expect(columns.map((column) => column.getAttribute('data-testid'))).toEqual(['member-column-service', 'member-column-library']);

    expect(within(service).getByRole('link', { name: 'service PR #12' })).toHaveAttribute('href', 'https://github.com/acme/service/pull/12');
    expect(within(library).getByRole('link', { name: 'library PR #7' })).toHaveAttribute('href', 'https://github.com/acme/library/pull/7');

    const review = within(library).getByRole('link', { name: 'library full review' }).getAttribute('href')!;
    const params = new URL(review, 'http://localhost').searchParams;
    expect(params.get('project')).toBe('library');
    expect(params.get('repo')).toBe('/p/library');
    expect(params.get('diffBase')).toBe('origin/main');
    expect(params.get('diffMode')).toBe('three-dot');

    expect(within(service).getByText('feature/pan-1 → release')).toBeInTheDocument();
    expect(within(service).getByTestId('member-counts-service')).toHaveTextContent('1 file · +5 −1');
    expect(within(library).getByTestId('member-counts-library')).toHaveTextContent('3 files · +40 −2');
    expect(within(service).getByText('Checks running')).toBeInTheDocument();
    expect(within(library).getByText('Checks passing')).toBeInTheDocument();
  });

  it('partial merge and tag wait', async () => {
    stubServer([{ ...SERVICE, blockers: undefined }, LIBRARY], {
      landedCount: 1,
      requiredCount: 2,
      blockers: [{ kind: 'release-wait', message: 'Waiting for library tag v2.4.0' }],
    });
    renderWithQuery(<MemberChanges issueId="PAN-1" />);

    expect(await screen.findByTestId('member-changes-landed')).toHaveTextContent('1 of 2 PRs merged');
    expect(within(screen.getByTestId('member-changes-summary')).getByText('Waiting for library tag v2.4.0')).toBeInTheDocument();
    expect(within(screen.getByTestId('member-column-library')).getByText('Merged')).toBeInTheDocument();
    expect(within(screen.getByTestId('member-column-service')).getByText('Not merged')).toBeInTheDocument();
  });

  it('loads the diff only on expand, from the member repository the server returned', async () => {
    const api = stubServer([SERVICE, LIBRARY]);
    renderWithQuery(<MemberChanges issueId="PAN-1" />);

    const library = await screen.findByTestId('member-column-library');
    expect(api.compareUrls()).toEqual([]);

    const toggle = within(library).getByRole('button', { name: 'Show diff' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(within(library).getByRole('button', { name: 'Hide diff' })).toHaveAttribute('aria-expanded', 'true');

    const fileButton = await within(library).findByRole('button', { name: /src\/a\.ts/ });
    expect(api.compareUrls()).toEqual(['/api/diffs/compare?repo=%2Fp%2Flibrary&base=origin%2Fmain&head=aaa111&mode=three-dot']);

    expect(fileButton).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(fileButton);
    expect(await within(library).findByTestId('patch-files')).toHaveTextContent('diff --git a/src/a.ts b/src/a.ts');
    expect(api.compareUrls()[1]).toBe('/api/diffs/compare?repo=%2Fp%2Flibrary&base=origin%2Fmain&head=aaa111&mode=three-dot&file=src%2Fa.ts');
  });

  it('shows text instead of a diff when the member has no registered repository path', async () => {
    const { repo: _repo, ...noRepo } = LIBRARY;
    const api = stubServer([SERVICE, noRepo]);
    renderWithQuery(<MemberChanges issueId="PAN-1" />);

    const library = await screen.findByTestId('member-column-library');
    expect(within(library).queryByRole('link', { name: 'library full review' })).toBeNull();
    fireEvent.click(within(library).getByRole('button', { name: 'Show diff' }));
    expect(within(library).getByText('Diff unavailable for this repository.')).toBeInTheDocument();
    expect(api.compareUrls()).toEqual([]);
  });
});

describe('IssueChangesBody member switch', () => {
  it('renders ChangedFilesView for an ordinary issue', async () => {
    stubServer([{ ...SERVICE, blockers: undefined }]);
    const { client } = renderWithQuery(<IssueChangesBody issueId="PAN-1" value="files" onSelect={vi.fn()} />);

    await waitFor(() => expect(client.getQueryState(['issue-members', 'PAN-1'])?.status).toBe('success'));
    expect(screen.getByTestId('mock-changed-files-view')).toBeInTheDocument();
    expect(screen.queryByTestId('member-changes')).toBeNull();
  });

  it.each([[409, 'success'], [500, 'error']])('renders ChangedFilesView when the members route answers %i', async (status, readStatus) => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'nope' }, status)));
    const { client } = renderWithQuery(<IssueChangesBody issueId="PAN-1" value="files" onSelect={vi.fn()} />);

    await waitFor(() => expect(client.getQueryState(['issue-members', 'PAN-1'])?.status).toBe(readStatus));
    expect(client.getQueryData(['issue-members', 'PAN-1']) ?? null).toBeNull();
    expect(screen.getByTestId('mock-changed-files-view')).toBeInTheDocument();
  });

  it('renders the member columns for a spanning issue', async () => {
    stubServer([SERVICE, LIBRARY]);
    renderWithQuery(<IssueChangesBody issueId="PAN-1" value="files" onSelect={vi.fn()} />);

    expect(await screen.findByTestId('member-changes')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-changed-files-view')).toBeNull();
  });
});
