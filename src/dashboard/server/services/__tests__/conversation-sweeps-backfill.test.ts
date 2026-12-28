/**
 * PAN-6497: startConversationSweeps() is the only caller of the conversation
 * model backfill. It must run once at boot, never at conversations.ts
 * route-module import, so CI workers that merely import the route module
 * never leave a fire-and-forget backfill's console RPCs pending at teardown.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  startConversationModelBackfill: vi.fn(),
  resolveSessionFile: vi.fn(),
  startWatchLooks: vi.fn(),
  stopWatchLooks: vi.fn(),
  startSettlePass: vi.fn(),
  stopSettlePass: vi.fn(),
  invalidate: vi.fn(),
  emitChanged: vi.fn(),
  wokenListeners: new Set<(names: readonly string[]) => void>(),
}));

vi.mock('../../../../lib/overdeck/conversation-runtime.js', () => ({
  startConversationModelBackfill: mocks.startConversationModelBackfill,
}));
vi.mock('../../../../lib/overdeck/conversation-reads.js', () => ({
  resolveSessionFile: mocks.resolveSessionFile,
}));
vi.mock('../../../../lib/overdeck/conversation-list.js', () => ({ invalidateConversationListEnrichmentCache: mocks.invalidate }));
vi.mock('../../../../lib/overdeck/conversation-schedules.js', () => ({ emitConversationSchedulesChanged: mocks.emitChanged }));
vi.mock('../../../../lib/overdeck/conversation-wake.js', () => ({
  onConversationsWoken: (listener: (names: readonly string[]) => void) => {
    mocks.wokenListeners.add(listener);
    return () => mocks.wokenListeners.delete(listener);
  },
}));
vi.mock('../pull-request-sync-service.js', () => ({
  startPullRequestSyncService: vi.fn(),
  stopPullRequestSyncService: vi.fn(),
}));
vi.mock('../pull-request-watch-looks.js', () => ({
  startPullRequestWatchLooks: () => { mocks.startWatchLooks(); return mocks.stopWatchLooks; },
}));
vi.mock('../conversation-schedule-service.js', () => ({
  startConversationScheduleService: vi.fn(),
  stopConversationScheduleService: vi.fn(),
}));
vi.mock('../conversation-idle-settle-service.js', () => ({
  startConversationIdleSettleService: () => false,
  stopConversationIdleSettleService: vi.fn(),
}));
vi.mock('../conversation-settle-service.js', () => ({
  startConversationSettleService: mocks.startSettlePass,
  stopConversationSettleService: mocks.stopSettlePass,
}));
vi.mock('../agent-token-sweep.js', () => ({
  startAgentTokenSweep: vi.fn(),
  stopAgentTokenSweep: vi.fn(),
}));

import { startConversationSweeps, stopConversationSweeps } from '../conversation-sweeps.js';

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('startConversationSweeps', () => {
  it('starts the conversation model backfill exactly once with resolveSessionFile', () => {
    startConversationSweeps();

    expect(mocks.startConversationModelBackfill).toHaveBeenCalledTimes(1);
    expect(mocks.startConversationModelBackfill).toHaveBeenCalledWith(mocks.resolveSessionFile);
  });

  it('starts and stops the looks at the watched pull requests with the other sweeps (PAN-7624)', () => {
    stopConversationSweeps();
    mocks.stopWatchLooks.mockClear();

    startConversationSweeps();
    expect(mocks.startWatchLooks).toHaveBeenCalledTimes(1);
    expect(mocks.stopWatchLooks).not.toHaveBeenCalled();

    stopConversationSweeps();
    expect(mocks.stopWatchLooks).toHaveBeenCalledTimes(1);
  });

  it('refreshes the list and tells the clients about each woken row, once, until it stops (PAN-7712)', () => {
    startConversationSweeps();
    startConversationSweeps();
    expect(mocks.wokenListeners.size).toBe(1);

    for (const listener of mocks.wokenListeners) listener(['successor', 'lead']);
    expect(mocks.invalidate).toHaveBeenCalledTimes(1);
    expect(mocks.emitChanged.mock.calls).toEqual([['successor'], ['lead']]);

    stopConversationSweeps();
    expect(mocks.wokenListeners.size).toBe(0);
  });

  it('starts and stops the settle pass (PAN-7712)', () => {
    startConversationSweeps();
    expect(mocks.startSettlePass).toHaveBeenCalledTimes(1);
    stopConversationSweeps();
    expect(mocks.stopSettlePass).toHaveBeenCalledTimes(1);
  });

  it('does not start the backfill when only stopConversationSweeps runs', () => {
    stopConversationSweeps();

    expect(mocks.startConversationModelBackfill).not.toHaveBeenCalled();
  });
});
