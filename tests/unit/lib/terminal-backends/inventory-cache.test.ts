/**
 * PAN-6441 FR-1: `liveAgentInventory()` shares one backend read across
 * concurrent callers and keeps a readable inventory for 2.5 s. An unreadable
 * (`null`) inventory is never kept, and invalidation (session create/kill)
 * forces the next read — including over a read already in flight.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

const backend = vi.hoisted(() => ({
  list: vi.fn(),
}));

vi.mock('../../../../src/lib/terminal-backends/launch.js', () => ({
  resolveLaunchBackend: async () => ({ name: 'tmux', list: backend.list }),
}));

const { liveAgentInventory, invalidateLiveAgentInventoryCache } = await import(
  '../../../../src/lib/terminal-backends/inventory.js'
);

function snapshot(paneId: string) {
  return { backend: 'tmux', paneId, terminalId: paneId, workspaceId: paneId, state: 'working', tokens: {} };
}

let previousTtl: string | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  previousTtl = process.env.OVERDECK_INVENTORY_CACHE_MS;
  process.env.OVERDECK_INVENTORY_CACHE_MS = '2500';
  invalidateLiveAgentInventoryCache();
  backend.list.mockReset();
});

afterEach(() => {
  invalidateLiveAgentInventoryCache();
  if (previousTtl === undefined) delete process.env.OVERDECK_INVENTORY_CACHE_MS;
  else process.env.OVERDECK_INVENTORY_CACHE_MS = previousTtl;
  vi.useRealTimers();
});

describe('liveAgentInventory cache (PAN-6441)', () => {
  it('coalesces concurrent liveAgentInventory() calls into one backend read', async () => {
    let release!: () => void;
    backend.list.mockImplementation(() => Effect.promise(() => new Promise<unknown[]>((resolve) => {
      release = () => resolve([snapshot('agent-a')]);
    })));

    const reads = [liveAgentInventory(), liveAgentInventory(), liveAgentInventory()];
    await vi.advanceTimersByTimeAsync(0);
    release();
    const results = await Promise.all(reads);

    expect(backend.list).toHaveBeenCalledTimes(1);
    for (const result of results) expect(result?.panes.map((pane) => pane.agentId)).toEqual(['agent-a']);
  });

  it('serves cached inventory within 2500ms TTL and refreshes after expiry', async () => {
    backend.list.mockImplementationOnce(() => Effect.succeed([snapshot('agent-a')]));
    backend.list.mockImplementationOnce(() => Effect.succeed([snapshot('agent-b')]));

    expect((await liveAgentInventory())?.panes[0]?.agentId).toBe('agent-a');
    await vi.advanceTimersByTimeAsync(2_499);
    expect((await liveAgentInventory())?.panes[0]?.agentId).toBe('agent-a');
    expect(backend.list).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect((await liveAgentInventory())?.panes[0]?.agentId).toBe('agent-b');
    expect(backend.list).toHaveBeenCalledTimes(2);
  });

  it('never caches null (indeterminate) inventory results', async () => {
    backend.list.mockImplementationOnce(() => Effect.fail(new Error('tmux timed out')));
    backend.list.mockImplementationOnce(() => Effect.succeed([snapshot('agent-a')]));

    await expect(liveAgentInventory()).resolves.toBeNull();
    expect((await liveAgentInventory())?.panes[0]?.agentId).toBe('agent-a');
    expect(backend.list).toHaveBeenCalledTimes(2);
  });

  it('invalidateLiveAgentInventoryCache() forces the next read to hit the backend', async () => {
    backend.list.mockImplementationOnce(() => Effect.succeed([snapshot('agent-a')]));
    backend.list.mockImplementationOnce(() => Effect.succeed([]));

    expect((await liveAgentInventory())?.panes).toHaveLength(1);
    invalidateLiveAgentInventoryCache();
    expect((await liveAgentInventory())?.panes).toEqual([]);
    expect(backend.list).toHaveBeenCalledTimes(2);
  });

  it('never stores a read that was in flight when the cache was invalidated', async () => {
    let releaseStale!: () => void;
    backend.list.mockImplementationOnce(() => Effect.promise(() => new Promise<unknown[]>((resolve) => {
      releaseStale = () => resolve([snapshot('agent-killed')]);
    })));
    backend.list.mockImplementation(() => Effect.succeed([]));

    const stale = liveAgentInventory();
    await vi.advanceTimersByTimeAsync(0);
    invalidateLiveAgentInventoryCache(); // e.g. the agent was killed mid-read
    const fresh = await liveAgentInventory();
    releaseStale();
    await stale;

    expect(fresh?.panes).toEqual([]);
    expect((await liveAgentInventory())?.panes).toEqual([]);
  });

  it('reads the backend every time when OVERDECK_INVENTORY_CACHE_MS=0', async () => {
    process.env.OVERDECK_INVENTORY_CACHE_MS = '0';
    backend.list.mockImplementation(() => Effect.succeed([snapshot('agent-a')]));

    await liveAgentInventory();
    await liveAgentInventory();
    expect(backend.list).toHaveBeenCalledTimes(2);
  });
});
