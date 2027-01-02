import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DiffPanel } from '../DiffPanel';

function renderPanel(repoPath?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DiffPanel
        mode="inline"
        agentId="conv-1"
        turnDiffSummaries={[]}
        diffUrlPrefix="/api/conversations/conv-1/diffs"
        repoPath={repoPath}
      />
    </QueryClientProvider>,
  );
}

function renderCompareOnly(props: { mode?: 'inline' | 'sheet'; onCompareChange?: (next: unknown) => void } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DiffPanel
        mode={props.mode ?? 'sheet'}
        compareOnly
        agentId=""
        turnDiffSummaries={[]}
        repoPath="/repo/path"
        onCompareChange={props.onCompareChange}
      />
    </QueryClientProvider>,
  );
}

function compareFetches(): URL[] {
  return vi.mocked(fetch).mock.calls
    .map(([url]) => new URL(String(url), 'http://localhost'))
    .filter((url) => url.pathname === '/api/diffs/compare');
}

beforeEach(() => {
  window.history.replaceState({}, '', '/conv/1');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/diffs/refs')) {
      return new Response(JSON.stringify({ branches: [], tags: [], commits: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ files: [] }), { status: 200 });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DiffPanel Compare view (PAN-4503)', () => {
  it('hides the Compare chip without a repoPath', () => {
    renderPanel();
    expect(screen.queryByText('Compare…')).toBeNull();
  });

  it('writes the applied compare to the URL and carries repo into the pop-out URL', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderPanel('/repo/path');

    fireEvent.click(screen.getByText('Compare…'));
    expect(screen.getByText('Pick a base and head to compare.')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Compare base ref'), { target: { value: 'v1' } });
    fireEvent.change(screen.getByLabelText('Compare head ref'), { target: { value: 'main' } });
    fireEvent.click(screen.getByLabelText('A...B, three-dot compare'));
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));

    const search = new URLSearchParams(window.location.search);
    expect(search.get('diffTurnId')).toBe('compare');
    expect(search.get('diffBase')).toBe('v1');
    expect(search.get('diffHead')).toBe('main');
    expect(search.get('diffMode')).toBe('three-dot');

    fireEvent.click(screen.getByLabelText('Open diff in new window'));
    const popoutUrl = new URL(String(open.mock.calls[0]?.[0]), 'http://localhost');
    expect(popoutUrl.pathname).toBe('/popout/diff');
    expect(popoutUrl.searchParams.get('repo')).toBe('/repo/path');
    expect(popoutUrl.searchParams.get('diffTurnId')).toBe('compare');
    expect(popoutUrl.searchParams.get('diffBase')).toBe('v1');
    expect(popoutUrl.searchParams.get('diffHead')).toBe('main');
    expect(popoutUrl.searchParams.get('diffMode')).toBe('three-dot');
  });
});

describe('DiffPanel compareOnly (PAN-6703)', () => {
  it('reads a short review URL as a compare selection and defaults to three-dot', async () => {
    window.history.replaceState({}, '', '/review?repo=%2Frepo%2Fpath&diffBase=main&diffHead=feat');
    renderCompareOnly();
    await waitFor(() => expect(compareFetches().length).toBeGreaterThan(0));
    const url = compareFetches()[0];
    expect(url.searchParams.get('repo')).toBe('/repo/path');
    expect(url.searchParams.get('base')).toBe('main');
    expect(url.searchParams.get('head')).toBe('feat');
    expect(url.searchParams.get('mode')).toBe('three-dot');
  });

  it('hides the turn strip and the pop-out button', () => {
    window.history.replaceState({}, '', '/review?repo=%2Frepo%2Fpath');
    renderCompareOnly({ mode: 'inline' });
    expect(screen.queryByText('All turns')).toBeNull();
    expect(screen.queryByText('vs main')).toBeNull();
    expect(screen.queryByText('Compare…')).toBeNull();
    expect(screen.queryByLabelText('Scroll turn list left')).toBeNull();
    expect(screen.queryByLabelText('Open diff in new window')).toBeNull();
    expect(screen.getByLabelText('Compare base ref')).toBeTruthy();
  });

  it('calls onCompareChange with the applied refs', () => {
    window.history.replaceState({}, '', '/review?repo=%2Frepo%2Fpath');
    const onCompareChange = vi.fn();
    renderCompareOnly({ onCompareChange });
    fireEvent.change(screen.getByLabelText('Compare base ref'), { target: { value: 'main' } });
    fireEvent.change(screen.getByLabelText('Compare head ref'), { target: { value: 'feat/x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(onCompareChange).toHaveBeenCalledWith({ base: 'main', head: 'feat/x', mode: 'three-dot' });
    const search = new URLSearchParams(window.location.search);
    expect(search.get('diffBase')).toBe('main');
    expect(search.get('diffHead')).toBe('feat/x');
  });

  it('keeps two-dot as the default outside compareOnly', async () => {
    window.history.replaceState({}, '', '/conv/1?diff=1&diffTurnId=compare&diffBase=main&diffHead=feat');
    renderPanel('/repo/path');
    await waitFor(() => expect(compareFetches().length).toBeGreaterThan(0));
    expect(compareFetches()[0].searchParams.get('mode')).toBe('two-dot');
  });
});
