import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/overdeck/merge-sync.js', () => ({ getAllActiveQueues: vi.fn(() => []) }));

import { checksWaitNote, recheckHold } from '../merge-check-wait.js';
import { _resetMergeRunsForTests, getMergeRun, setMergeRun, type MergeCheckWait } from '../merge-queue-service.js';

const FE = 'src/dashboard/frontend/src/';
const wait = (number: number, since: number, files = [`${FE}A.tsx`]): MergeCheckWait =>
  ({ repository: 'o/r', number, targetBranch: 'main', files, since });

describe('checksWaitNote (PAN-7238)', () => {
  it.each([
    [{ checks: 'pending', pendingChecks: 20 }, 'waits for 20 checks of #7227'],
    [{ checks: 'pending', pendingChecks: 1 }, 'waits for 1 check of #7227'],
    [{ checks: 'none' }, 'waits for the checks of #7227'],
    [{ checks: 'green', mergeable: null }, 'waits until GitHub knows whether #7227 can merge'],
  ] as const)('%j reads "%s"', (facts, note) => expect(checksWaitNote(7227, facts)).toBe(note));
});

describe('recheckHold (PAN-7238)', () => {
  beforeEach(() => _resetMergeRunsForTests());

  it('holds a merge behind an older re-check of the same file', () => {
    setMergeRun('PAN-1', { phase: 'queued', checkWait: wait(11, 100) });
    expect(recheckHold('PAN-2', 'o/r', [`${FE}A.tsx`])).toBe(`waits for the checks of #11 (PAN-1), which also changes ${FE}A.tsx`);
  });

  it('holds nothing for another file or another repository', () => {
    setMergeRun('PAN-1', { phase: 'queued', checkWait: wait(11, 100) });
    expect(recheckHold('PAN-2', 'o/r', ['src/lib/b.ts'])).toBeNull();
    expect(recheckHold('PAN-2', 'o/other', [`${FE}A.tsx`])).toBeNull();
  });

  it('never makes two merges wait for each other: only the younger one waits', () => {
    setMergeRun('PAN-1', { phase: 'queued', checkWait: wait(11, 100) });
    setMergeRun('PAN-2', { phase: 'queued', checkWait: wait(12, 200) });
    expect(recheckHold('PAN-1', 'o/r', [`${FE}A.tsx`], 100)).toBeNull();
    expect(recheckHold('PAN-2', 'o/r', [`${FE}A.tsx`], 200)).toContain('#11');
  });

  it('ends the hold when the other merge starts, lands or fails', () => {
    setMergeRun('PAN-1', { phase: 'queued', checkWait: wait(11, 100) });
    setMergeRun('PAN-1', { notes: 'waits for 3 checks of #11' });
    expect(getMergeRun('PAN-1')?.checkWait?.number).toBe(11);
    setMergeRun('PAN-1', { phase: 'merging' });
    expect(recheckHold('PAN-2', 'o/r', [`${FE}A.tsx`])).toBeNull();
  });
});
