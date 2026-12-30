/**
 * PAN-6143 (WI-7, D-7, D-11) — the Loop page's PRs column.
 */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DerivedIssueState, Issue } from '../../../types';
import type { LoopPrRow, LoopPrStage } from '../../../lib/loop/groups';
import type { SimpleIssueDerivation } from '../../../lib/simple/derive';
import { LoopPrsColumn, type LoopPrsColumnProps } from '../LoopPrsColumn';

const confirmMock = vi.fn(async (_opts: unknown) => true);

vi.mock('../../DialogProvider', async () => {
  const actual = await vi.importActual<typeof import('../../DialogProvider')>('../../DialogProvider');
  return { ...actual, useConfirm: () => confirmMock, useAlert: () => vi.fn(async () => {}) };
});
vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test-csrf' })),
}));
vi.mock('../../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));

function prRow(id: string, stage: LoopPrStage, over: Partial<LoopPrRow> = {}): LoopPrRow {
  const derivation = {
    issue: { id, identifier: id, title: `Title of ${id}`, status: 'Todo', priority: 3, labels: [], url: '', createdAt: '', updatedAt: '' } as Issue,
    pipelineState: 'generic',
    agents: [],
  } as unknown as SimpleIssueDerivation;
  return {
    derivation,
    derived: { issueId: id, state: 'in-review' } as DerivedIssueState,
    stage,
    number: Number(id.split('-')[1]),
    isMergeRequest: false,
    checks: 'passed',
    review: 'Approved',
    projectKey: 'overdeck',
    ...over,
  };
}

function groups(over: Partial<Record<LoopPrStage, LoopPrRow[]>> = {}): Record<LoopPrStage, LoopPrRow[]> {
  return { ready: [], fixes: [], review: [], building: [], outside: [], merged: [], ...over };
}

function renderColumn(props: Partial<LoopPrsColumnProps> = {}) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  const onOpen = vi.fn();
  render(<LoopPrsColumn groups={groups()} focused selectedKey={null} onSelect={vi.fn()} onOpen={onOpen} {...props} />, { wrapper });
  return { onOpen };
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('LoopPrsColumn', () => {
  it('renders the stage headers in order', () => {
    renderColumn({
      groups: groups({
        merged: [prRow('PAN-6', 'merged')],
        outside: [prRow('PAN-5', 'outside', { review: 'Never reviewed', checks: null })],
        building: [prRow('PAN-4', 'building')],
        review: [prRow('PAN-3', 'review')],
        fixes: [prRow('PAN-2', 'fixes', { checks: 'failed' })],
        ready: [prRow('PAN-1', 'ready')],
      }),
    });

    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'Ready to merge1',
      'Needs fixes1',
      'In review1',
      'Being built1',
      'Outside the pipeline1',
      'Merged this week1',
    ]);
    expect(screen.getByText('checks failed')).toBeTruthy();
    expect(screen.getByText('Never reviewed')).toBeTruthy();
  });

  it('merges a ready PR only after the confirm resolves true', async () => {
    confirmMock.mockResolvedValueOnce(true);
    renderColumn({ groups: groups({ ready: [prRow('PAN-1', 'ready')] }) });

    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));

    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/issues/PAN-1/merge', expect.objectContaining({ method: 'POST' })));
    expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({ title: 'Merge PAN-1 to main?', confirmLabel: 'Merge to main' }));
  });

  it('sends no merge request when the confirm is cancelled', async () => {
    confirmMock.mockResolvedValueOnce(false);
    renderColumn({ groups: groups({ ready: [prRow('PAN-1', 'ready')] }) });

    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));

    await waitFor(() => expect(confirmMock).toHaveBeenCalled());
    await Promise.resolve();
    // The only request is the column's acceptance read (PAN-6515); no merge is posted.
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url)).filter((url) => !url.startsWith('/api/projects/'))).toEqual([]);
  });

  it('offers Merge only on ready rows', () => {
    renderColumn({ groups: groups({ review: [prRow('PAN-3', 'review')], building: [prRow('PAN-4', 'building')] }) });
    expect(screen.queryByRole('button', { name: 'Merge' })).toBeNull();
  });

  it('labels a merge request !418', () => {
    renderColumn({ groups: groups({ building: [prRow('MIN-418', 'building', { isMergeRequest: true, number: 418 })] }) });
    expect(screen.getByTestId('loop-pr-row').textContent).toContain('!418');
  });

  it('opens the issue when the title is clicked', () => {
    const { onOpen } = renderColumn({ groups: groups({ review: [prRow('PAN-3', 'review')] }) });
    fireEvent.click(screen.getByRole('button', { name: 'Title of PAN-3' }));
    expect(onOpen).toHaveBeenCalledWith('PAN-3');
  });

  it('shows 5 merged rows, then Show <n> more', () => {
    renderColumn({ groups: groups({ merged: Array.from({ length: 7 }, (_, i) => prRow(`PAN-${10 + i}`, 'merged')) }) });
    expect(screen.getAllByTestId('loop-pr-row')).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: 'Show 2 more' }));
    expect(screen.getAllByTestId('loop-pr-row')).toHaveLength(7);
  });

  it('shows No pull requests yet with no rows', () => {
    renderColumn();
    expect(screen.getByText('No pull requests yet')).toBeTruthy();
  });
});

describe('LoopPrsColumn acceptance summaries (PAN-6515)', () => {
  const head = 'b'.repeat(40);
  const readyView = (id: string) => ({
    issueId: id,
    status: 'ready',
    head: { sha: head, source: 'workspace' },
    criteria: [{
      itemId: 'intake', subItemId: 'intake.ac1', title: `Criterion of ${id}`, scenarioId: 'alpha', status: 'passed', reason: null,
      receipt: {
        evaluationId: '11111111-1111-4111-8111-111111111111', replayOf: null, commit: head, outcome: 'pass', reason: null, detail: null,
        observations: [], startedAt: '2026-12-01T10:00:00.000Z', finishedAt: '2026-12-01T10:00:01.000Z', durationMs: 1, evidence: [], dropped: [], replayable: false,
      },
      receiptCount: 1,
    }],
    counts: { passed: 1, failed: 0, absent: 0, stale: 0, unavailable: 0 },
    replays: [],
  });

  function stubAcceptance(enabled: boolean) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/projects/p/acceptance')) {
        const ids = new URL(url, 'http://local').searchParams.get('issues')?.split(',') ?? [];
        return Response.json({ projectKey: 'p', enabled, issues: enabled ? Object.fromEntries(ids.map((id) => [id, readyView(id)])) : {} });
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  const acceptanceCalls = (fetchMock: ReturnType<typeof stubAcceptance>) =>
    fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api/projects/'));

  it('loop-rows.ac1: one read names every non-merged row of the project, and each row shows its summary', async () => {
    const fetchMock = stubAcceptance(true);
    renderColumn({
      groups: groups({
        ready: [prRow('PAN-1', 'ready', { projectKey: 'p' })],
        review: [prRow('PAN-2', 'review', { projectKey: 'p' }), prRow('PAN-3', 'review', { projectKey: 'p' })],
      }),
    });
    await waitFor(() => expect(screen.getAllByTestId('acceptance-toggle')).toHaveLength(3));
    expect(acceptanceCalls(fetchMock)).toEqual(['/api/projects/p/acceptance?issues=PAN-1,PAN-2,PAN-3']);
    expect(screen.getAllByTestId('acceptance-toggle').map((b) => b.textContent)).toEqual([
      'Acceptance · 1 passed', 'Acceptance · 1 passed', 'Acceptance · 1 passed',
    ]);
  });

  it('loop-rows.ac2: a disabled project shows no summary, and a merged row is neither read nor shown', async () => {
    const fetchMock = stubAcceptance(false);
    renderColumn({
      groups: groups({
        review: [prRow('PAN-2', 'review', { projectKey: 'p' })],
        merged: [prRow('PAN-9', 'merged', { projectKey: 'p' })],
      }),
    });
    await waitFor(() => expect(acceptanceCalls(fetchMock)).toEqual(['/api/projects/p/acceptance?issues=PAN-2']));
    await Promise.resolve();
    expect(screen.queryByTestId('acceptance-summary')).toBeNull();
  });

  it('loop-rows.ac3: expanding a row summary neither selects nor opens the row', async () => {
    stubAcceptance(true);
    const onSelect = vi.fn();
    const { onOpen } = renderColumn({ onSelect, groups: groups({ review: [prRow('PAN-2', 'review', { projectKey: 'p' })] }) });
    const toggle = await screen.findByTestId('acceptance-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.mouseDown(toggle);
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Criterion of PAN-2')).toBeTruthy();
    expect(onSelect).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
  });
});
