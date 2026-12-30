/**
 * PAN-4753 WI-10 (FR-20, R3): a car row's pill, its one action and the route
 * that action posts to, the Merge-alone confirm for a live-batch member, and
 * the expanded detail.
 */
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { registerDrawerHost } from '../../../../lib/openIssue';
import { useDashboardStore } from '../../../../lib/store';
import { TrainCarRow } from '../TrainCarRow';
import { callsTo, car, mockFetch, renderWithClient } from './fixtures';

const mocks = vi.hoisted(() => ({ confirm: vi.fn(async (_opts: { title: string; message: string }) => true) }));

vi.mock('../../../DialogProvider', () => ({ useConfirm: () => mocks.confirm }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

function renderRow(overrides: Parameters<typeof car>[0] = {}) {
  return renderWithClient(<TrainCarRow car={car(overrides)} order={1} projectKey="overdeck" projectName="overdeck" />);
}

describe('TrainCarRow', () => {
  beforeEach(() => {
    mocks.confirm.mockClear();
    mocks.confirm.mockResolvedValue(true);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['cooldown', 'Cooling down'],
    ['merging', 'Merging'],
    ['blocked', 'Blocked'],
    ['failed', 'Last merge failed'],
    ['held', 'Waiting for batch'],
    ['ready', 'Ready'],
  ] as const)('%s shows its pill', (state, text) => {
    mockFetch({});
    renderRow({ state, mergeAt: state === 'cooldown' ? new Date(Date.now() + 60_000).toISOString() : null });
    expect(screen.getByTestId('car-pill-PAN-1').textContent).toContain(text);
  });

  it('opens the drawer on the number and the title, and only the arrow unfolds the row (PAN-8027)', () => {
    mockFetch({});
    const unregister = registerDrawerHost();
    renderRow({ state: 'ready', title: 'Sort the projects' });
    for (const name of ['PAN-1', 'Sort the projects']) {
      useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } });
      fireEvent.click(screen.getByRole('button', { name }));
      expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-1');
      expect(screen.queryByTestId('train-car-detail-PAN-1')).toBeNull();
    }
    useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } });
    fireEvent.click(screen.getByRole('button', { name: 'Expand PAN-1' }));
    expect(screen.getByTestId('train-car-detail-PAN-1')).toBeInTheDocument();
    expect(useDashboardStore.getState().drawer.issueId).toBeNull();
    unregister();
  });

  it('Cancel during the cooldown deletes the auto-merge row', async () => {
    const fetchImpl = mockFetch({ 'DELETE /api/merge-train/auto-merge/PAN-1': { ok: true } });
    renderRow({ state: 'cooldown', mergeAt: new Date(Date.now() + 60_000).toISOString(), autoMergeRowId: 7 });
    fireEvent.click(screen.getByTestId('car-cancel-PAN-1'));
    await waitFor(() => expect(callsTo(fetchImpl, 'DELETE', '/api/merge-train/auto-merge/PAN-1')).toHaveLength(1));
  });

  // PAN-7238: a merge that waits holds no slot and makes no progress, and can still be cancelled.
  it('says what a waiting merge waits for, and cancels it', async () => {
    const fetchImpl = mockFetch({ 'DELETE /api/merge-train/auto-merge/PAN-1': { queued: true } });
    renderWithClient(
      <TrainCarRow car={car({ state: 'merging', step: 'queued' })} order={1} projectKey="overdeck" projectName="overdeck"
        run={{ step: 'queued', notes: 'waits for 20 checks of #7227', failed: false, waiting: true }} />,
    );
    expect(screen.getByTestId('car-pill-PAN-1').textContent).toBe('Waits for 20 checks of #7227');
    fireEvent.click(screen.getByTestId('car-cancel-PAN-1'));
    await waitFor(() => expect(callsTo(fetchImpl, 'DELETE', '/api/merge-train/auto-merge/PAN-1')).toHaveLength(1));
  });

  // PAN-7352: a cancelled PR waits for a person, so the closed row says who stopped it.
  it('names who cancelled the auto-merge, and schedules it again', async () => {
    const fetchImpl = mockFetch({ 'POST /api/merge-train/auto-merge/schedule': { status: 'pending' } });
    renderRow({ state: 'ready', autoMergeCancelled: { by: 'conv-flywheel', at: null } });
    expect(screen.getByTestId('auto-merge-cancelled-PAN-1').textContent).toContain('Auto-merge cancelled by conv-flywheel');
    expect(screen.getByTestId('car-merge-PAN-1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('auto-merge-reschedule-PAN-1'));
    await waitFor(() => expect(callsTo(fetchImpl, 'POST', '/api/merge-train/auto-merge/schedule')).toHaveLength(1));
    const [, init] = callsTo(fetchImpl, 'POST', '/api/merge-train/auto-merge/schedule')[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ issueId: 'PAN-1', kind: 'feature' });
  });

  it('says "the operator" for a cancel from the dashboard', () => {
    mockFetch({});
    renderRow({ autoMergeCancelled: { by: 'operator', at: null } });
    expect(screen.getByTestId('auto-merge-cancelled-PAN-1').textContent).toContain('Auto-merge cancelled by the operator');
  });

  it.each([
    ['a batch-routed car', { state: 'held', route: 'batch' }],
    ['a blocked car', { state: 'blocked' }],
  ] as const)('offers no schedule button the server would refuse: %s', (_label, over) => {
    mockFetch({});
    renderRow({ ...over, autoMergeCancelled: { by: 'operator', at: null } });
    expect(screen.getByTestId('auto-merge-cancelled-PAN-1')).toBeTruthy();
    expect(screen.queryByTestId('auto-merge-reschedule-PAN-1')).toBeNull();
  });

  it('Retry after a failure posts the issue merge after a confirm', async () => {
    const fetchImpl = mockFetch({ 'POST /api/issues/PAN-1/merge': { success: true } });
    renderRow({ state: 'failed' });
    fireEvent.click(screen.getByTestId('car-retry-PAN-1'));
    await waitFor(() => expect(callsTo(fetchImpl, 'POST', '/api/issues/PAN-1/merge')).toHaveLength(1));
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
  });

  it('Merge posts merge-next for this car', async () => {
    const fetchImpl = mockFetch({ 'POST /api/merge-train/merge-next': { outcomes: [{ issueId: 'PAN-1', result: 'merged' }] } });
    renderRow({ state: 'ready' });
    fireEvent.click(screen.getByTestId('car-merge-PAN-1'));
    await waitFor(() => expect(callsTo(fetchImpl, 'POST', '/api/merge-train/merge-next')).toHaveLength(1));
    const [, init] = callsTo(fetchImpl, 'POST', '/api/merge-train/merge-next')[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ n: 1, project: 'overdeck', issueId: 'PAN-1' });
  });

  it('says that a merge was queued, not that it merged (PAN-7238)', async () => {
    mockFetch({ 'POST /api/merge-train/merge-next': { outcomes: [{ issueId: 'PAN-1', result: 'queued', reason: 'Queued for merge: waits for the checks of #7' }] } });
    renderRow({ state: 'ready' });
    fireEvent.click(screen.getByTestId('car-merge-PAN-1'));
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('PAN-1: Queued for merge: waits for the checks of #7'));
  });

  it('Merge on a live-batch member asks first, naming the batch it voids', async () => {
    const fetchImpl = mockFetch({});
    mocks.confirm.mockResolvedValue(false);
    renderRow({ state: 'held', liveBatch: 'uat/pan-train-1114-2' });
    fireEvent.click(screen.getByTestId('car-merge-PAN-1'));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(mocks.confirm.mock.calls[0]![0].message).toBe(
      'Merge PAN-1 alone? This voids batch pan-train-1114-2; its other members wait for the next batch.',
    );
    expect(callsTo(fetchImpl, 'POST', '/api/merge-train/merge-next')).toHaveLength(0);
  });

  it('merging and blocked cars offer no action', () => {
    mockFetch({});
    renderRow({ state: 'merging' });
    expect(screen.queryByRole('button', { name: /^(Merge|Retry|Cancel)$/ })).toBeNull();
  });

  it('expanded: branch, ready N ago, blockers, UAT notes and the step tracker', () => {
    mockFetch({});
    renderRow({
      state: 'failed',
      readyAt: new Date(Date.now() - 22 * 60_000).toISOString(),
      step: 'rebasing',
      notes: 'rebase conflict in src/x.ts',
      blockers: [{ type: 'merge_conflict', summary: 'conflicts with main', details: 'src/x.ts' }],
      uatNotes: 'Open the inspector and check it loads in under a second.',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Expand PAN-1' }));
    const detail = screen.getByTestId('train-car-detail-PAN-1');
    expect(detail.textContent).toContain('feature/pan-1');
    expect(detail.textContent).toContain('#11');
    expect(detail.textContent).toContain('ready 22m ago');
    expect(detail.textContent).toContain('Merge policy');
    expect(screen.getByTestId('blocker-list').textContent).toContain('src/x.ts');
    expect(screen.getByTestId('car-uat-notes-PAN-1').textContent).toContain('under a second');
    expect(screen.getByTestId('merge-step-tracker').textContent).toContain('rebase conflict in src/x.ts');
  });

  it('a manual-merge project\'s expanded car says the toggle merges by hand (PAN-5965)', () => {
    mockFetch({});
    renderWithClient(
      <TrainCarRow car={car({ state: 'failed' })} order={1} projectKey="overdeck" projectName="overdeck" manualMerge="gitlab" />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Expand PAN-1' }));
    const toggle = screen.getByRole('group', { name: 'Auto-merge policy' });
    expect(toggle.getAttribute('title')).toContain('this project merges by hand');
  });
});
