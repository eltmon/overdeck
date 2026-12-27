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
}));

vi.mock('../../../../lib/overdeck/conversation-runtime.js', () => ({
  startConversationModelBackfill: mocks.startConversationModelBackfill,
}));
vi.mock('../../../../lib/overdeck/conversation-reads.js', () => ({
  resolveSessionFile: mocks.resolveSessionFile,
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

  it('does not start the backfill when only stopConversationSweeps runs', () => {
    stopConversationSweeps();

    expect(mocks.startConversationModelBackfill).not.toHaveBeenCalled();
  });
});
