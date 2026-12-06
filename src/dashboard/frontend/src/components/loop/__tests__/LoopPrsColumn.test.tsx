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
    expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({ title: 'Merge #1 into main?', confirmLabel: 'Merge' }));
  });

  it('sends no merge request when the confirm is cancelled', async () => {
    confirmMock.mockResolvedValueOnce(false);
    renderColumn({ groups: groups({ ready: [prRow('PAN-1', 'ready')] }) });

    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));

    await waitFor(() => expect(confirmMock).toHaveBeenCalled());
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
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
