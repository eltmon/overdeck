// PAN-5338 WI-7: the pop-out diff window gets the explorer root from the
// `root` URL param and shows the same Diff/Preview switch as the inline panel.

import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useCodexAutoRetry', () => ({ useCodexAutoRetry: () => undefined }));

// The shadow-DOM renderer and the diff worker pool are out of scope here.
vi.mock('@pierre/diffs/react', () => ({
  Virtualizer: ({ children }: { children: ReactNode }) => <div data-testid="virtualizer">{children}</div>,
  FileDiff: ({ fileDiff }: { fileDiff: { name: string } }) => <div data-testid="file-diff">{fileDiff.name}</div>,
  WorkerPoolContextProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useWorkerPool: () => undefined,
}));
vi.mock('@pierre/diffs/worker/worker.js?worker', () => ({ default: class {} }));

import { StandaloneDiffPopoutRoute } from '../StandaloneRoutes';

const NEW_FILE_PATCH = [
  'diff --git a/docs/a.md b/docs/a.md',
  'new file mode 100644',
  'index 0000000..1111111',
  '--- /dev/null',
  '+++ b/docs/a.md',
  '@@ -0,0 +1,1 @@',
  '+# Title',
  '',
].join('\n');

function renderRoute() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <StandaloneDiffPopoutRoute />
    </QueryClientProvider>,
  );
}

describe('StandaloneDiffPopoutRoute Markdown preview (PAN-5338)', () => {
  beforeEach(() => {
    window.history.pushState(
      {},
      '',
      '/popout/diff?diff=1&prefix=%2Fapi%2Fconversations%2Fc1%2Fdiffs&diffTurnId=t1&diffFilePath=docs%2Fa.md&root=issue%3APAN-1',
    );
    globalThis.fetch = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/conversations/c1/diffs') {
        return {
          ok: true,
          json: async () => ({
            summaries: [
              {
                turnId: 't1',
                completedAt: '2024-01-01T00:00:00Z',
                status: 'completed',
                files: [{ path: 'docs/a.md', kind: 'A' }],
              },
            ],
          }),
        } as Response;
      }
      if (url.pathname === '/api/conversations/c1/diffs/t1') {
        return { ok: true, json: async () => ({ diff: NEW_FILE_PATCH }) } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.history.pushState({}, '', '/');
  });

  it('renders the Preview tab and the rendered heading once clicked', async () => {
    renderRoute();

    const previewTab = await screen.findByRole('tab', { name: 'Preview' });
    previewTab.click();

    expect(await screen.findByRole('heading', { level: 1, name: 'Title' })).toBeInTheDocument();
  });
});

describe('StandaloneDiffPopoutRoute bad diff source (PAN-6704)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.history.pushState({}, '', '/popout/diff?diff=1&prefix=%2Fapi%2Fconversations%2Fconv-x%2Fdiffs');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.history.pushState({}, '', '/');
  });

  function countPrefixFetches(fetchMock: ReturnType<typeof vi.fn>): number {
    return fetchMock.mock.calls.filter(([input]) => {
      const url = new URL(String(input), 'http://localhost');
      return url.pathname === '/api/conversations/conv-x/diffs';
    }).length;
  }

  it.each(['?prefix=%2Fapi%2Fconversations%2Fconv-x%2Fdiffs', '', '?diffTurnId=compare'])('has one main area and one main heading at %s (PAN-8432)', (search) => {
    globalThis.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ summaries: [] }) }) as unknown as Response);
    window.history.pushState({}, '', `/popout/diff${search}`);
    renderRoute();
    expect(within(screen.getByRole('main')).getByRole('heading', { level: 1, name: 'Changes' })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('stops polling and shows the server reason on a 404', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => ({ error: 'Conversation not found' }),
    }) as unknown as Response);
    globalThis.fetch = fetchMock;

    renderRoute();

    expect(await screen.findByText("Couldn't load this diff: Conversation not found (HTTP 404)")).toBeInTheDocument();
    expect(screen.queryByText(/retrying/)).not.toBeInTheDocument();

    await vi.advanceTimersByTimeAsync(15_000);

    expect(countPrefixFetches(fetchMock)).toBe(1);
  });

  it('keeps polling and shows the retrying message on a 500', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: 'boom' }),
    }) as unknown as Response);
    globalThis.fetch = fetchMock;

    renderRoute();

    expect(await screen.findByText('Failed to load this diff — retrying…')).toBeInTheDocument();

    await vi.advanceTimersByTimeAsync(5_100);

    expect(countPrefixFetches(fetchMock)).toBeGreaterThanOrEqual(2);
  });
});

describe('StandaloneDiffPopoutRoute compare mode (PAN-6704)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.history.pushState({}, '', '/');
  });

  /** The compare view's two other reads: the ref suggestions, and the compare diff itself. */
  function compareResponse(url: URL): Response {
    const body = url.pathname === '/api/diffs/refs'
      ? { branches: [], tags: [], commits: [] }
      : { files: [{ path: 'docs/a.md', kind: 'M' }] };
    return { ok: true, json: async () => body } as unknown as Response;
  }

  function compareRequests(fetchMock: ReturnType<typeof vi.fn>): URL[] {
    return fetchMock.mock.calls
      .map(([input]) => new URL(String(input), 'http://localhost'))
      .filter((url) => url.pathname === '/api/diffs/compare');
  }

  it('shows the prefix error as a status notice and still requests the compare diff', async () => {
    window.history.pushState(
      {},
      '',
      '/popout/diff?diff=1&prefix=%2Fapi%2Fconversations%2Fconv-x%2Fdiffs&diffTurnId=compare&diffBase=main&diffHead=feature&repo=%2Frepo',
    );
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/conversations/conv-x/diffs') {
        return { ok: false, status: 404, json: async () => ({ error: 'Conversation not found' }) } as unknown as Response;
      }
      return compareResponse(url);
    });
    globalThis.fetch = fetchMock;

    renderRoute();

    expect(
      await screen.findByText('Turn list unavailable: Conversation not found (HTTP 404)'),
    ).toBeInTheDocument();

    const requests = compareRequests(fetchMock);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests[0]!.searchParams.get('base')).toBe('main');
    expect(requests[0]!.searchParams.get('head')).toBe('feature');
  });

  it('renders without a prefix and still requests the compare diff', async () => {
    window.history.pushState(
      {},
      '',
      '/popout/diff?diff=1&diffTurnId=compare&diffBase=main&diffHead=feature&repo=%2Frepo',
    );
    const fetchMock = vi.fn(async (input: string | URL) => compareResponse(new URL(String(input), 'http://localhost')));
    globalThis.fetch = fetchMock;

    renderRoute();

    expect(await screen.findByText('Turn list unavailable: no conversation diff source.')).toBeInTheDocument();
    expect(screen.queryByText('Missing diff source.')).not.toBeInTheDocument();
    expect(compareRequests(fetchMock).length).toBeGreaterThan(0);
  });
});
