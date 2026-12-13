/**
 * PAN-4501: a conversation with zero completed turns (no edit turns yet, or a
 * whole-conversation / vs-main view) must still show its file list from
 * /diffs/full or /diffs/vs-main, never the "No completed turns yet." message
 * that used to gate on turnDiffSummaries being empty.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// DiffPanel now pulls in ChatMarkdown (via DiffMarkdownPreview → MarkdownTab),
// whose useColorTheme module needs a real zustand store (getState, subscribe)
// from useTheme — a plain stub is not enough, so this uses the real store,
// same as DiffPanel.compare.test.tsx (PAN-5338).

vi.mock('../../hooks/useDiffPreferences', () => ({
  useDiffPreferences: () => ({
    prefs: {
      diffRenderMode: 'stacked',
      diffWordWrap: false,
      lineDiffType: 'word-alt',
      diffIndicators: 'bars',
      hunkSeparators: 'line-info',
      expandUnchanged: false,
      collapsedContextThreshold: 1,
      lineHoverHighlight: 'disabled',
      disableLineNumbers: false,
      enableLineSelection: false,
      ignoreWhitespace: false,
    },
    update: vi.fn(),
  }),
}));

import { DiffPanel } from '../DiffPanel';

function renderPanel(props: Partial<React.ComponentProps<typeof DiffPanel>> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <DiffPanel
        mode="inline"
        agentId="agent-1"
        turnDiffSummaries={[]}
        diffUrlPrefix="/api/conversations/c1/diffs"
        isolateSelection
        {...props}
      />
    </QueryClientProvider>,
  );
}

function mockFetchFiles(files: Array<{ path: string; additions?: number; deletions?: number }>) {
  (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
    ok: true,
    json: async () => ({ files, diff: '' }),
  } as Response);
}

describe('DiffPanel zero-turn file lists (PAN-4501)', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn();
  });

  it('fetches /full and renders files when there are zero turn summaries', async () => {
    mockFetchFiles([{ path: 'x.ts', additions: 1, deletions: 0 }]);

    renderPanel();

    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith('/api/conversations/c1/diffs/full'));
    expect(await screen.findByText('x.ts')).toBeInTheDocument();
    expect(screen.queryByText('No completed turns yet.')).not.toBeInTheDocument();
  });

  it('fetches /vs-main and renders files when defaultView is vs-main', async () => {
    mockFetchFiles([{ path: 'x.ts', additions: 1, deletions: 0 }]);

    renderPanel({ defaultView: 'vs-main' });

    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith('/api/conversations/c1/diffs/vs-main'));
    expect(await screen.findByText('x.ts')).toBeInTheDocument();
  });

  it('fetches the file-scoped vs-main URL after clicking a file', async () => {
    mockFetchFiles([{ path: 'x.ts', additions: 1, deletions: 0 }]);

    renderPanel({ defaultView: 'vs-main' });

    const fileEntry = await screen.findByText('x.ts');
    fireEvent.click(fileEntry);

    await waitFor(() =>
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/conversations/c1/diffs/vs-main?file=x.ts'),
    );
  });

  it('fetches the file-scoped full URL after clicking a file under All turns (PAN-5338 WI-10)', async () => {
    mockFetchFiles([{ path: 'x.ts', additions: 1, deletions: 0 }]);

    renderPanel();

    const fileEntry = await screen.findByText('x.ts');
    fireEvent.click(fileEntry);

    await waitFor(() =>
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/conversations/c1/diffs/full?file=x.ts'),
    );
  });

  it('never renders "No completed turns yet." with zero turn summaries', async () => {
    mockFetchFiles([]);

    renderPanel();

    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    expect(screen.queryByText('No completed turns yet.')).not.toBeInTheDocument();
  });
});

describe('DiffPanel truncated turn file list (PAN-6483)', () => {
  const file = (i: number) => ({ path: `f${i}.ts`, kind: 'modified', additions: 1, deletions: 0 });

  beforeEach(() => {
    globalThis.fetch = vi.fn();
  });

  it('fetches ?filesOnly=1 for a turn whose summary was capped and lists every file', async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => (url.includes('filesOnly=1')
        ? { agentId: 'agent-1', turnId: 't1', fromTurnId: 't0', files: Array.from({ length: 60 }, (_, i) => file(i)) }
        : { files: [], diff: '' }),
    }) as Response);

    renderPanel({
      diffUrlPrefix: undefined,
      turnDiffSummaries: [{
        turnId: 't1',
        completedAt: '2026-12-13T00:00:00.000Z',
        files: Array.from({ length: 50 }, (_, i) => file(i)),
        totalFiles: 60,
        filesTruncated: true,
      }],
    });

    fireEvent.click(await screen.findByTitle('t1'));

    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith('/api/agents/agent-1/diffs/t1?filesOnly=1'));
    expect(await screen.findByText('f59.ts')).toBeInTheDocument();
  });

  it('makes no turn fetch for a summary that was not capped', async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: async () => ({ files: [], diff: '' }),
    } as Response);

    renderPanel({
      diffUrlPrefix: undefined,
      turnDiffSummaries: [{ turnId: 't1', completedAt: '2026-12-13T00:00:00.000Z', files: [file(0), file(1)] }],
    });

    fireEvent.click(await screen.findByTitle('t1'));

    expect(await screen.findByText('f1.ts')).toBeInTheDocument();
    const urls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.startsWith('/api/agents/agent-1/diffs/t1'))).toBe(false);
  });
});
