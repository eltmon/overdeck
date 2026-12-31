/** PAN-8035: Board and List are one page. The same filter shows the same issues, and it lives in the address. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../lib/store';
import { workUrlFor } from '../../lib/work/workRoute';
import type { DerivedIssueState, Issue } from '../../types';
import { DialogProvider } from '../DialogProvider';
import type { WorkLayout } from './WorkFilterBar';
import { WorkIssues } from './WorkIssues';

function issue(id: string, over: Partial<Issue> = {}): Issue {
  return {
    id, identifier: id, title: `Title of ${id}`, status: 'Todo', priority: 3, labels: [], url: 'https://example.com/1',
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', ...over,
  };
}
const pr = (over: object) => ({ url: 'https://example.com/8', number: 8, reviewState: 'none', checks: 'green', mergeable: true, ...over });
const PROJECT = { id: 'a', name: 'Alpha' } as Issue['project'];
const ISSUES = [
  issue('PAN-1', { labels: ['ui'] }), issue('PAN-2', { labels: ['ready'] }), issue('PAN-3', { hasPlan: true, project: PROJECT }), issue('PAN-4', { labels: ['ui'], project: PROJECT }),
  issue('PAN-5'), issue('PAN-6'), issue('PAN-7', { status: 'Done' }), issue('PAN-8', { status: 'Done', labels: ['closed-out'] }),
];
const DERIVED = {
  'PAN-4': { issueId: 'PAN-4', state: 'working', pr: pr({ checks: 'red' }) },
  'PAN-5': { issueId: 'PAN-5', state: 'in-review', pr: pr({ mergeable: false }) },
  'PAN-6': { issueId: 'PAN-6', state: 'ready', pr: pr({}) },
} as unknown as Record<string, DerivedIssueState>;
const CANCELED = [issue('PAN-20', { status: 'Canceled' }), issue('PAN-21', { status: 'Duplicate' })];

let canceledAnswer: () => Response;
const reads = (path: string) => vi.mocked(fetch).mock.calls.filter(([input]) => String(input).startsWith(path)).length;

function show(url: string) {
  window.history.replaceState(null, '', url);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const page = (layout: WorkLayout) => <QueryClientProvider client={client}><DialogProvider><WorkIssues layout={layout} /></DialogProvider></QueryClientProvider>;
  const view = render(page(url.startsWith('/work/board') ? 'board' : 'list'));
  return {
    ...view,
    /** As a click on the other tab does it: the address of that view, then its layout. */
    change(layout: WorkLayout) {
      window.history.pushState(null, '', workUrlFor(layout, window.location.search));
      view.rerender(page(layout));
    },
  };
}
const listIds = () => [...document.querySelectorAll<HTMLElement>('[data-component="issue-row"]')].map((row) => row.dataset.issueId!);
const headers = () => [...document.querySelectorAll('[data-component="phase-header"]')].map((header) => header.textContent);
const boardIds = () => [...document.querySelectorAll<HTMLElement>('[data-testid^="kanban-column-"] [data-testid^="issue-card-"]')].map((card) => card.dataset.testid!.slice('issue-card-'.length));
const boardReady = () => waitFor(() => expect(document.querySelector('[data-testid="board-columns"]')).not.toBeNull(), { timeout: 10_000 });
const listReady = () => waitFor(() => expect(document.querySelector('[data-component="pipeline-view"]')).not.toBeNull(), { timeout: 10_000 });

beforeEach(() => {
  canceledAnswer = () => Response.json(CANCELED);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).startsWith('/api/issues?cycle=canceled')) return canceledAnswer();
    if (String(input) === '/api/metrics/summary') return Response.json({ today: { totalCost: 0, agentCount: 0, activeCount: 0, stuckCount: 0, warningCount: 0 } });
    return Response.json({});
  }));
  useDashboardStore.setState({
    issuesRaw: ISSUES, derivedIssueStateByIssueId: DERIVED, backendPanesById: {}, agentsById: {}, drawer: { issueId: null, tab: 'overview' },
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
});
/** A read that waited for another one starts after the page is gone, so the stub stays until no new one comes. */
async function readsEnded() {
  for (let before = -1; before !== vi.mocked(fetch).mock.calls.length;) {
    before = vi.mocked(fetch).mock.calls.length;
    await new Promise((done) => setTimeout(done, 0));
  }
}
// Unmounted first: a page that is still there would read again without the stub.
afterEach(async () => { cleanup(); vi.useRealTimers(); await readsEnded(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('WorkIssues', () => {
  it('draws the five groups of the List in their order with their counts', async () => {
    show('/work/list');
    await listReady();
    expect(headers()).toEqual(['Building1', 'Review and merge2', 'Planned1', 'Not started2', 'Done1']);
    expect(listIds()).toEqual(['PAN-4', 'PAN-5', 'PAN-6', 'PAN-3', 'PAN-1', 'PAN-2', 'PAN-7']);
    expect(screen.getByTestId('work-issue-count')).toHaveTextContent('7 issues');
  });

  it('writes a filter of the bar to the address, and keeps it on a change of the layout and on a new load', async () => {
    const view = show('/work/list');
    await listReady();
    fireEvent.click(screen.getByRole('button', { name: 'Review and merge 2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Blocked' }));
    expect(listIds()).toEqual(['PAN-5']);
    expect(window.location.search).toBe('?phase=review&blocked=1');

    view.change('board');
    expect(`${window.location.pathname}${window.location.search}`).toBe('/work/board?phase=review&blocked=1');
    expect(screen.getByRole('button', { name: 'Blocked' })).toHaveAttribute('aria-pressed', 'true');

    view.unmount();
    show(`/work/list${window.location.search}`);
    await listReady();
    expect(listIds()).toEqual(['PAN-5']);
    expect(screen.getByRole('button', { name: 'Review and merge 1' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('has the filter again after Back from another page', async () => {
    show('/work/list?phase=planned');
    await listReady();
    act(() => { window.history.pushState(null, '', '/settings'); window.dispatchEvent(new PopStateEvent('popstate')); });
    expect(listIds()).toHaveLength(7);
    act(() => { window.history.replaceState(null, '', '/work/list?phase=planned'); window.dispatchEvent(new PopStateEvent('popstate')); });
    expect(listIds()).toEqual(['PAN-3']);
  });

  it('shows the same issues in sections by project or by label', async () => {
    show('/work/list');
    await listReady();
    const all = new Set(listIds());
    const group = screen.getByRole('combobox', { name: 'Group issues' });
    fireEvent.change(group, { target: { value: 'project' } });
    expect(headers()).toEqual(['Alpha2', 'No project5']);
    expect(new Set(listIds())).toEqual(all);
    fireEvent.change(group, { target: { value: 'label' } });
    expect(headers()).toEqual(['ready1', 'ui2', 'No label4']);
    expect(new Set(listIds())).toEqual(all);
  });

  it('asks the server for the canceled issues only while "Canceled" is chosen', async () => {
    show('/work/list');
    await listReady();
    expect(reads('/api/issues?cycle=canceled')).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Canceled' }));
    expect(screen.getByTestId('work-issues-note')).toHaveTextContent('Loading the canceled issues…');
    await waitFor(() => expect(listIds()).toEqual(['PAN-20', 'PAN-21']));
    expect(fetch).toHaveBeenCalledWith('/api/issues?cycle=canceled&includeCompleted=true');
    expect(headers()).toEqual(['Canceled1', 'Duplicate1']);
  });

  it('says that there are no canceled issues', async () => {
    canceledAnswer = () => Response.json([]);
    show('/work/list?show=canceled');
    await waitFor(() => expect(screen.getByTestId('work-issues-note')).toHaveTextContent('No canceled issues.'));
  });

  it('asks for the canceled issues again 30 seconds after a failure, and not because the layout changes', async () => {
    vi.useFakeTimers();
    canceledAnswer = () => new Response(null, { status: 500 });
    const view = show('/work/list?show=canceled');
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await pass(100);
    expect(screen.getByTestId('work-issues-note')).toHaveTextContent('Overdeck could not read the canceled issues. It asks again in 30 seconds.');
    for (const layout of ['board', 'list'] as const) {
      view.change(layout);
      await pass(10_000);
    }
    expect(reads('/api/issues?cycle=canceled')).toBe(1);
    canceledAnswer = () => Response.json(CANCELED);
    await pass(10_500);
    expect(reads('/api/issues?cycle=canceled')).toBe(2);
    expect(listIds()).toEqual(['PAN-20', 'PAN-21']);
  });

  it.each([
    ['', 7], ['phase=not-started', 2], ['phase=planned', 1], ['phase=building', 1], ['phase=review', 2], ['phase=done', 1],
    ['blocked=1', 2], ['noPr=1', 2], ['ready=1', 1], ['closedOut=1', 8], ['phase=review&blocked=1', 1], ['sort=open&phase=not-started', 2], ['show=canceled', 2],
  ])('shows the same issues in both layouts with "%s"', async (search, count) => {
    const view = show(`/work/list?${search}`);
    await listReady();
    await waitFor(() => expect(listIds()).toHaveLength(count));
    const inList = listIds();
    view.change('board');
    await boardReady();
    expect(boardIds().sort()).toEqual(inList.sort());
    expect(screen.getByTestId('work-issue-count')).toHaveTextContent(`${count} issue`);
  });
});
