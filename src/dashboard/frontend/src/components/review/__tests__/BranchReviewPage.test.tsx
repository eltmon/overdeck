import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { branchReviewPath, type ReviewBranch, type ReviewBranchesResponse, type ReviewReposResponse } from '@overdeck/contracts';

vi.mock('../../DiffWorkerPoolProvider', () => ({
  DiffWorkerPoolProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import BranchReviewPage from '../BranchReviewPage';

function branch(overrides: Partial<ReviewBranch> & { name: string }): ReviewBranch {
  return {
    sha: 'a'.repeat(40), subject: `work on ${overrides.name}`, date: '2026-12-18T00:00:00Z',
    ahead: 1, aheadCapped: false, aheadOfBase: 1, parent: null, base: 'main', upstream: null,
    ...overrides,
  };
}

const stacked: ReviewBranchesResponse = {
  repoRoot: '/r',
  defaultBase: { ref: 'main', sha: 'b'.repeat(40) },
  truncated: false,
  branches: [
    branch({ name: 'feat-b', ahead: 3, aheadOfBase: 1, parent: 'feat-a', base: 'feat-a' }),
    branch({ name: 'feat-a', ahead: 2, aheadOfBase: 2, upstream: { ref: 'origin/feat-a', ahead: 0, behind: 0, gone: false } }),
  ],
};

let repos: ReviewReposResponse;
let branchesByRepo: Record<string, ReviewBranchesResponse>;

function fetchedUrls(pathname: string): URL[] {
  return vi.mocked(fetch).mock.calls
    .map(([url]) => new URL(String(url), 'http://localhost'))
    .filter((url) => url.pathname === pathname);
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <BranchReviewPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  repos = { projects: [{ key: 'p', name: 'Project P', repos: [{ name: '.', path: '/r' }] }] };
  branchesByRepo = { '/r': stacked };
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/diffs/review-repos') return new Response(JSON.stringify(repos), { status: 200 });
    if (url.pathname === '/api/diffs/branches') {
      return new Response(JSON.stringify(branchesByRepo[url.searchParams.get('repo') ?? '']), { status: 200 });
    }
    if (url.pathname === '/api/diffs/refs') {
      return new Response(JSON.stringify({ branches: [], tags: [], commits: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ files: [] }), { status: 200 });
  }));
  window.history.replaceState({}, '', '/review?project=p');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('BranchReviewPage (PAN-6703)', () => {
  it('shows the commits ahead of the stack parent and the upstream status', async () => {
    renderPage();
    expect(await screen.findByText('feat-b')).toBeTruthy();
    expect(screen.getByText('1 commit ahead of feat-a')).toBeTruthy();
    expect(screen.getByText('feat-b').closest('li')?.textContent).toContain('stacked on feat-a');
    expect(screen.getAllByText('· not pushed', { exact: false })).toHaveLength(1);
    expect(screen.getByText('2 commits ahead of main')).toBeTruthy();
    expect(screen.getByText('· pushed', { exact: false })).toBeTruthy();
  });

  it('selects a branch: pushes the review URL, fetches the compare and fills the compare bar', async () => {
    renderPage();
    fireEvent.click(await screen.findByText('feat-b'));

    const search = new URLSearchParams(window.location.search);
    expect(window.location.pathname).toBe('/review');
    expect(search.get('project')).toBe('p');
    expect(search.get('repo')).toBe('/r');
    expect(search.get('diffHead')).toBe('feat-b');
    expect(search.get('diffBase')).toBe('feat-a');
    expect(search.get('diffMode')).toBe('three-dot');

    await waitFor(() => expect(fetchedUrls('/api/diffs/compare').length).toBeGreaterThan(0));
    const compare = fetchedUrls('/api/diffs/compare').at(-1)!;
    expect(compare.searchParams.get('repo')).toBe('/r');
    expect(compare.searchParams.get('base')).toBe('feat-a');
    expect(compare.searchParams.get('head')).toBe('feat-b');
    expect(compare.searchParams.get('mode')).toBe('three-dot');

    expect((screen.getByLabelText('Compare base ref') as HTMLInputElement).value).toBe('feat-a');
    expect((screen.getByLabelText('Compare head ref') as HTMLInputElement).value).toBe('feat-b');
    expect(screen.getByText('feat-b').closest('button')?.getAttribute('aria-current')).toBe('true');
  });

  it('renders one section per repo of a two-repo project', async () => {
    repos = { projects: [{ key: 'p', name: 'Project P', repos: [{ name: 'fe', path: '/fe' }, { name: 'be', path: '/be' }] }] };
    branchesByRepo = {
      '/fe': { ...stacked, repoRoot: '/fe', branches: [branch({ name: 'fe-work' })] },
      '/be': { ...stacked, repoRoot: '/be', branches: [branch({ name: 'be-work' })] },
    };
    renderPage();
    expect(await screen.findByRole('heading', { name: 'fe' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'be' })).toBeTruthy();
    expect(await screen.findByText('be-work')).toBeTruthy();
    expect(fetchedUrls('/api/diffs/branches').map((url) => url.searchParams.get('repo')).sort()).toEqual(['/be', '/fe']);
  });

  it('explains a missing default base', async () => {
    branchesByRepo = { '/r': { repoRoot: '/r', defaultBase: null, branches: [], truncated: false } };
    renderPage();
    expect(await screen.findByText('No base branch found', { exact: false })).toBeTruthy();
  });

  it('opens a branch in a new window with its review URL', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderPage();
    fireEvent.click(await screen.findByLabelText('Open feat-b in new window'));
    expect(open).toHaveBeenCalledWith(
      branchReviewPath({ project: 'p', repo: '/r', head: 'feat-b', base: 'feat-a', mode: 'three-dot' }),
      '_blank',
      'width=1200,height=850',
    );
  });
});
