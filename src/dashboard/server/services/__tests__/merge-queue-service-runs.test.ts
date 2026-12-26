import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/overdeck/merge-sync.js', () => ({ getAllActiveQueues: vi.fn(() => []) }));

import {
  _resetMergeRunsForTests,
  clearManualQueueRun,
  getMergeRun,
  mergeRunInFlight,
  setMergeRun,
} from '../merge-queue-service.js';

// PAN-5774: a run waiting in the project merge queue ends with its queue entry.
describe('clearManualQueueRun (PAN-5774)', () => {
  beforeEach(() => _resetMergeRunsForTests());

  it('drops a run waiting in the merge queue', () => {
    setMergeRun('pan-1', { phase: 'queued', step: 'queued' });

    expect(clearManualQueueRun('PAN-1')).toBe(true);
    expect(getMergeRun('PAN-1')).toBeNull();
  });

  it.each([
    { name: 'an automatic run waiting for its retry', patch: { phase: 'queued' as const, step: 'verifying' } },
    { name: 'a merge in progress', patch: { phase: 'merging' as const, step: 'rebasing' } },
    { name: 'a failed run', patch: { phase: 'failed' as const, notes: 'rebase conflict' } },
  ])('leaves $name alone', ({ patch }) => {
    setMergeRun('PAN-1', patch);

    expect(clearManualQueueRun('PAN-1')).toBe(false);
    expect(getMergeRun('PAN-1')).toMatchObject(patch);
  });
});

describe('gaveSlotBack (PAN-7238)', () => {
  beforeEach(() => _resetMergeRunsForTests());

  it.each(['merged', 'failed'] as const)('is kept while the merge request goes on, and forgotten once it %s', (end) => {
    setMergeRun('PAN-1', { phase: 'queued', gaveSlotBack: true });
    setMergeRun('PAN-1', { phase: 'merging', step: 'validating-pr' });
    expect(getMergeRun('PAN-1')?.gaveSlotBack).toBe(true);
    setMergeRun('PAN-1', { phase: end });
    expect(getMergeRun('PAN-1')?.gaveSlotBack).toBeUndefined();
  });
});

describe('mergeRunInFlight (PAN-5774)', () => {
  it.each([
    ['queued', true], ['merging', true], ['verifying', true], ['merged', false], ['failed', false],
  ] as const)('%s is in flight: %s', (phase, inFlight) => {
    expect(mergeRunInFlight({ phase })).toBe(inFlight);
  });

  it('no run is not in flight', () => {
    expect(mergeRunInFlight(null)).toBe(false);
  });
});
