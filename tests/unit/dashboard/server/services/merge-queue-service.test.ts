import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getAllActiveQueuesMock, state } = vi.hoisted(() => ({
  getAllActiveQueuesMock: vi.fn(),
  state: { peer: false, draining: false },
}));
vi.mock('../../../../../src/lib/boot-gates.js', () => ({ isPeerDashboardProcess: () => state.peer }));
vi.mock('../../../../../src/lib/shutdown/drain-record.js', () => ({ isShutdownDrainingSync: () => state.draining }));

vi.mock('../../../../../src/lib/overdeck/merge-sync.js', () => ({
  getAllActiveQueues: getAllActiveQueuesMock,
}));

import {
  resumeQueuedMerges,
  MERGE_QUEUE_TICK_MS,
  setMergeQueueAdvanceHandler,
  startMergeQueueTick,
  stopMergeQueueTick,
} from '../../../../../src/dashboard/server/services/merge-queue-service.js';

describe('merge-queue-service', () => {
  const advanceHandler = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    setMergeQueueAdvanceHandler(advanceHandler);
  });

  // PAN-3328: boot recovery hands the whole project queue to the advance, not the
  // single head issue. Handing over `queue[0]` meant a head that could no longer
  // merge bounced on every boot and nothing behind it was ever reached.
  it('advances each idle project queue rather than triggering its head issue', async () => {
    getAllActiveQueuesMock.mockReturnValue([
      { projectKey: 'pan', current: null, queue: ['PAN-2', 'PAN-3'], queueLength: 2 },
      { projectKey: 'min', current: 'MIN-1', queue: ['MIN-2'], queueLength: 1 },
      { projectKey: 'ops', current: null, queue: ['OPS-9'], queueLength: 1 },
    ]);

    await resumeQueuedMerges();

    expect(advanceHandler).toHaveBeenCalledTimes(2);
    expect(advanceHandler).toHaveBeenCalledWith('pan');
    expect(advanceHandler).toHaveBeenCalledWith('ops');
  });

  it('does nothing when every project already has an active merge', async () => {
    getAllActiveQueuesMock.mockReturnValue([
      { projectKey: 'pan', current: 'PAN-1', queue: ['PAN-2'], queueLength: 1 },
    ]);

    await resumeQueuedMerges();

    expect(advanceHandler).not.toHaveBeenCalled();
  });

  it('does nothing for a project whose queue is empty', async () => {
    getAllActiveQueuesMock.mockReturnValue([
      { projectKey: 'pan', current: null, queue: [], queueLength: 0 },
    ]);

    await resumeQueuedMerges();

    expect(advanceHandler).not.toHaveBeenCalled();
  });
});

// PAN-7238: after a restart three entries waited until the next `pan merge`.
describe('startMergeQueueTick (PAN-7238)', () => {
  const advanceHandler = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    Object.assign(state, { peer: false, draining: false });
    setMergeQueueAdvanceHandler(advanceHandler);
    getAllActiveQueuesMock.mockReturnValue([{ projectKey: 'pan', current: null, queue: ['PAN-1'], queueLength: 1 }]);
  });
  afterEach(() => {
    stopMergeQueueTick();
    vi.useRealTimers();
  });

  it('walks the queue at boot and then by itself', async () => {
    await expect(startMergeQueueTick()).resolves.toBe(true);
    expect(advanceHandler).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * MERGE_QUEUE_TICK_MS);
    expect(advanceHandler).toHaveBeenCalledTimes(3);
  });

  it('starts nothing while a shutdown drains, and never in a peer dashboard', async () => {
    await startMergeQueueTick();
    state.draining = true;
    await vi.advanceTimersByTimeAsync(MERGE_QUEUE_TICK_MS);
    expect(advanceHandler).toHaveBeenCalledTimes(1);
    stopMergeQueueTick();
    state.peer = true;
    await expect(startMergeQueueTick()).resolves.toBe(false);
  });
});
