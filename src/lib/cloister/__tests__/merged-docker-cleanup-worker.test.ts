import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  emitActivityEntry: vi.fn(),
  getPrFacts: vi.fn(),
  teardownWorkspaceDockerByName: vi.fn(),
  goesOnAfterPr: vi.fn((_issueId: string, _mergedPr?: number | null) => false),
}));

vi.mock('../../planning/next-part.js', () => ({ goesOnAfterPr: mocks.goesOnAfterPr }));

vi.mock('../../activity-logger.js', () => ({
  emitActivityEntry: mocks.emitActivityEntry,
}));

vi.mock('../pr-facts.js', () => ({
  getPrFacts: mocks.getPrFacts,
}));

vi.mock('../../workspace-manager/docker.js', () => ({
  teardownWorkspaceDockerByName: mocks.teardownWorkspaceDockerByName,
}));

import {
  enqueueMergedDockerCleanup,
  getMergedDockerCleanupStateForTests,
  reconcileMergedDockerCleanupQueue,
  resetMergedDockerCleanupWorkerForTests,
  waitForMergedDockerCleanupIdleForTests,
} from '../merged-docker-cleanup-worker.js';

describe('merged Docker cleanup worker', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-26T12:00:00.000Z'));
    await resetMergedDockerCleanupWorkerForTests();
    vi.clearAllMocks();
    mocks.getPrFacts.mockResolvedValue({ merged: true });
  });

  afterEach(async () => {
    await resetMergedDockerCleanupWorkerForTests();
    vi.useRealTimers();
  });

  it('deduplicates issues and drains Docker teardown serially', async () => {
    let active = 0;
    let maxActive = 0;
    mocks.teardownWorkspaceDockerByName.mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      return { networkRemoved: true, steps: ['Removed network'] };
    });

    expect(enqueueMergedDockerCleanup('PAN-5559')).toBe('Queued merged-issue Docker cleanup for PAN-5559');
    expect(enqueueMergedDockerCleanup('pan-5559')).toBeNull();
    expect(enqueueMergedDockerCleanup('PAN-5560')).toBe('Queued merged-issue Docker cleanup for PAN-5560');
    await waitForMergedDockerCleanupIdleForTests();

    expect(mocks.teardownWorkspaceDockerByName.mock.calls).toEqual([
      ['pan-5559', { wipeVolumes: 'caches' }],
      ['pan-5560', { wipeVolumes: 'caches' }],
    ]);
    expect(maxActive).toBe(1);
    expect(getMergedDockerCleanupStateForTests('PAN-5559')).toBeNull();
    expect(getMergedDockerCleanupStateForTests('PAN-5560')).toBeNull();
  });

  it('backs off failed cleanup and retries on a later patrol', async () => {
    mocks.teardownWorkspaceDockerByName
      .mockResolvedValueOnce({ networkRemoved: false, steps: ['Network still present'] })
      .mockResolvedValueOnce({ networkRemoved: true, steps: ['Removed network'] });

    enqueueMergedDockerCleanup('PAN-5559');
    await waitForMergedDockerCleanupIdleForTests();

    expect(getMergedDockerCleanupStateForTests('PAN-5559')).toMatchObject({
      attempts: 1,
      nextAttemptAt: Date.parse('2026-07-26T12:01:00.000Z'),
      running: false,
    });
    expect(enqueueMergedDockerCleanup('PAN-5559')).toBeNull();
    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(enqueueMergedDockerCleanup('PAN-5559')).toBeNull();
    await waitForMergedDockerCleanupIdleForTests();

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledTimes(2);
    expect(getMergedDockerCleanupStateForTests('PAN-5559')).toBeNull();
  });

  it('drops a queued entry when the next part of the issue was requested, and removes nothing (PAN-8466)', async () => {
    mocks.getPrFacts.mockResolvedValue({ merged: true, number: 8420 });
    mocks.teardownWorkspaceDockerByName.mockResolvedValue({ networkRemoved: false, steps: ['Network still present'] });
    enqueueMergedDockerCleanup('PAN-5559');
    await waitForMergedDockerCleanupIdleForTests();
    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledTimes(1);

    mocks.goesOnAfterPr.mockReturnValueOnce(true);
    await vi.advanceTimersByTimeAsync(60_000);
    enqueueMergedDockerCleanup('PAN-5559');
    await waitForMergedDockerCleanupIdleForTests();

    expect(mocks.goesOnAfterPr).toHaveBeenLastCalledWith('PAN-5559', 8420);
    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledTimes(1);
    expect(getMergedDockerCleanupStateForTests('PAN-5559')).toBeNull();
  });

  it('fails closed when the forge cannot answer whether the PR merged', async () => {
    mocks.getPrFacts.mockResolvedValue({ merged: false, error: 'gh pr view failed' });

    enqueueMergedDockerCleanup('PAN-5559');
    await waitForMergedDockerCleanupIdleForTests();

    expect(mocks.teardownWorkspaceDockerByName).not.toHaveBeenCalled();
    expect(getMergedDockerCleanupStateForTests('PAN-5559')).toMatchObject({
      attempts: 1,
      running: false,
    });
  });

  it('uses the merge-agent\'s fresh verification when the forge has not caught up', async () => {
    mocks.getPrFacts.mockResolvedValue({ merged: false });
    mocks.teardownWorkspaceDockerByName.mockResolvedValue({
      networkRemoved: true,
      steps: ['Removed network'],
    });

    enqueueMergedDockerCleanup('PAN-5559', { mergeVerified: true });
    await waitForMergedDockerCleanupIdleForTests();

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('pan-5559', { wipeVolumes: 'caches' });
    expect(getMergedDockerCleanupStateForTests('PAN-5559')).toBeNull();
  });

  it('prunes failed entries that disappear from the patrol eligible set', async () => {
    mocks.teardownWorkspaceDockerByName.mockResolvedValue({
      networkRemoved: false,
      steps: ['Network still present'],
    });

    enqueueMergedDockerCleanup('PAN-5559');
    await waitForMergedDockerCleanupIdleForTests();
    expect(getMergedDockerCleanupStateForTests('PAN-5559')).not.toBeNull();

    expect(reconcileMergedDockerCleanupQueue([])).toEqual([]);
    expect(getMergedDockerCleanupStateForTests('PAN-5559')).toBeNull();
  });

  it('preserveIssueIds keeps a queued entry (PAN-6442)', async () => {
    mocks.teardownWorkspaceDockerByName.mockResolvedValue({
      networkRemoved: false,
      steps: ['Network still present'],
    });

    enqueueMergedDockerCleanup('PAN-5559');
    await waitForMergedDockerCleanupIdleForTests();
    expect(getMergedDockerCleanupStateForTests('PAN-5559')).not.toBeNull();

    expect(reconcileMergedDockerCleanupQueue([], [' pan-5559 '])).toEqual([]);
    expect(getMergedDockerCleanupStateForTests('PAN-5559')).not.toBeNull();
  });

  it('cancels a reopened issue before a later worker wake-up', async () => {
    mocks.teardownWorkspaceDockerByName
      .mockResolvedValueOnce({ networkRemoved: false, steps: ['Network still present'] })
      .mockResolvedValueOnce({ networkRemoved: true, steps: ['Removed network'] });

    enqueueMergedDockerCleanup('PAN-5559');
    await waitForMergedDockerCleanupIdleForTests();
    await vi.advanceTimersByTimeAsync(60_000);
    mocks.getPrFacts.mockImplementation(async (issueId: string) => ({
      merged: issueId !== 'PAN-5559',
    }));

    enqueueMergedDockerCleanup('PAN-5560');
    await waitForMergedDockerCleanupIdleForTests();

    expect(mocks.teardownWorkspaceDockerByName.mock.calls).toEqual([
      ['pan-5559', { wipeVolumes: 'caches' }],
      ['pan-5560', { wipeVolumes: 'caches' }],
    ]);
    expect(getMergedDockerCleanupStateForTests('PAN-5559')).toBeNull();
    expect(getMergedDockerCleanupStateForTests('PAN-5560')).toBeNull();
  });
});
