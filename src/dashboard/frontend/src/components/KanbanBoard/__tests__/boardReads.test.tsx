/**
 * PAN-8035 — what the Board asks the server: again 30 seconds after a failure and never because the
 * layout changes, and the state of the stacks only for the issues that can have one.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../../lib/store';
import { workUrlFor } from '../../../lib/work/workRoute';
import type { DerivedIssueState, Issue } from '../../../types';
import { DialogProvider } from '../../DialogProvider';
import type { WorkLayout } from '../../work/WorkFilterBar';
import { WorkIssues } from '../../work/WorkIssues';

const READS = ['/api/costs/by-issue', '/api/workspace-stack-health', '/api/metrics/summary'] as const;
const METRICS = { today: { totalCost: 1, agentCount: 0, activeCount: 0, stuckCount: 0, warningCount: 0 }, topSpenders: { agents: [], issues: [] } };

let failing = false;
const urls = (path: string) => vi.mocked(fetch).mock.calls.map(([input]) => String(input)).filter((url) => url.startsWith(path));
const counts = () => READS.map((path) => urls(path).length);

function issue(n: number): Issue {
  return {
    id: `PAN-${n}`, identifier: `PAN-${n}`, title: `Issue ${n}`, status: 'Todo', priority: 3, labels: [], url: 'https://example.com/1',
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  };
}

function seed(issues: Issue[], derived: Record<string, Pick<DerivedIssueState, 'issueId' | 'state'>>) {
  useDashboardStore.setState({
    issuesRaw: issues, derivedIssueStateByIssueId: derived, backendPanesById: {}, agentsById: {}, drawer: { issueId: null, tab: 'overview' },
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
}

function show() {
  window.history.replaceState(null, '', '/work/board');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (layout: WorkLayout) => <QueryClientProvider client={client}><DialogProvider><WorkIssues layout={layout} /></DialogProvider></QueryClientProvider>;
  const view = render(page('board'));
  return {
    ...view,
    change(layout: WorkLayout) {
      window.history.pushState(null, '', workUrlFor(layout, window.location.search));
      view.rerender(page(layout));
    },
  };
}
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (failing && READS.some((path) => url.startsWith(path))) return new Response(null, { status: 500 });
    if (url.startsWith('/api/costs/by-issue')) return Response.json({ issues: [{ issueId: 'PAN-1', totalCost: 12.5 }] });
    if (url.startsWith('/api/metrics/summary')) return Response.json(METRICS);
    if (url.startsWith('/api/workspace-stack-health')) return Response.json({ workspaces: {} });
    if (url === '/api/registered-projects' || url.startsWith('/api/conversations') || url === '/api/agent-requests') return Response.json([]);
    return Response.json({});
  }));
}

// Both layouts load lazily. After the first time they render at once, also with fake timers.
beforeAll(async () => {
  stubFetch();
  seed([issue(1)], {});
  const view = show();
  await waitFor(() => expect(screen.getByTestId('board-columns')).toBeInTheDocument(), { timeout: 10_000 });
  view.change('list');
  await waitFor(() => expect(document.querySelector('[data-component="pipeline-view"]')).not.toBeNull(), { timeout: 10_000 });
  view.unmount();
  vi.unstubAllGlobals();
});

beforeEach(() => { failing = false; stubFetch(); vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('the reads of the Board (PAN-8035)', () => {
  it('asks again 30 seconds after a failure, and a change of the layout asks nothing', async () => {
    failing = true;
    seed([issue(1)], { 'PAN-1': { issueId: 'PAN-1', state: 'working' } });
    const view = show();
    await pass(100);
    expect(counts()).toEqual([1, 1, 1]);
    for (const layout of ['list', 'board', 'list', 'board'] as const) {
      view.change(layout);
      await pass(100);
    }
    await pass(28_000);
    expect(counts()).toEqual([1, 1, 1]);
    await pass(2_500);
    expect(counts()).toEqual([2, 2, 2]);
  });

  it('keeps the costs on the cards after a read that failed', async () => {
    seed([issue(1)], {});
    show();
    await pass(100);
    expect(screen.getByTestId('card-cost-PAN-1')).toHaveTextContent('12.5');
    failing = true;
    await pass(61_000);
    expect(urls('/api/costs/by-issue').length).toBeGreaterThan(1);
    expect(screen.getByTestId('card-cost-PAN-1')).toHaveTextContent('12.5');
  });

  it('asks for the stacks only of the issues in Building and in Review and merge', async () => {
    const issues = Array.from({ length: 2000 }, (_, n) => issue(n + 1));
    seed(issues, { 'PAN-7': { issueId: 'PAN-7', state: 'working' }, 'PAN-9': { issueId: 'PAN-9', state: 'in-review' }, 'PAN-11': { issueId: 'PAN-11', state: 'merged' } });
    show();
    await pass(100);
    expect(urls('/api/workspace-stack-health')).toEqual(['/api/workspace-stack-health?issueIds=PAN-7%2CPAN-9']);
  });
});
