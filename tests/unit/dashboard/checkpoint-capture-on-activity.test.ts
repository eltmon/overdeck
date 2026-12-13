/**
 * PAN-6483: startCheckpointCaptureOnActivity with the checkpoint manager mocked.
 * A separate file from domain-services.test.ts, which runs the real
 * captureCheckpoint and must not see these mocks.
 */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StoredEvent } from '../../../src/dashboard/server/event-store.js';

const checkpoint = vi.hoisted(() => ({
  captureCheckpoint: vi.fn(),
  listCheckpoints: vi.fn(),
  diffCheckpointFiles: vi.fn(),
}));

vi.mock('../../../src/lib/checkpoint/checkpoint-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/checkpoint/checkpoint-manager.js')>()),
  captureCheckpoint: checkpoint.captureCheckpoint,
  listCheckpoints: checkpoint.listCheckpoints,
  diffCheckpointFiles: checkpoint.diffCheckpointFiles,
  isCheckpointTargetDisabled: () => false,
}));

const gitDirFs = vi.hoisted(() => ({ findGitToplevel: vi.fn(async (dir: string): Promise<string | null> => dir) }));
vi.mock('../../../src/lib/git/git-dir-fs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/git/git-dir-fs.js')>()),
  findGitToplevel: gitDirFs.findGitToplevel,
}));

import { startCheckpointCaptureOnActivity } from '../../../src/dashboard/server/services/domain-services.js';

type Listener = (event: StoredEvent) => void;

function harness() {
  let listener: Listener | null = null;
  const store = {
    subscribe: (next: Listener) => {
      listener = next;
      return () => {};
    },
    appendAsync: vi.fn(async (_event: unknown) => 0),
  };
  const getAgentById = vi.fn(async (_agentId: string) => ({ status: 'running', workspace: '/w' }));
  const fire = () => listener?.({
    type: 'agent.activity_changed',
    sequence: 1,
    timestamp: new Date().toISOString(),
    payload: { agentId: 'agent-pan-6483' },
  } as never);
  const stop = startCheckpointCaptureOnActivity(store as never, getAgentById);
  return { store, getAgentById, fire, stop };
}

const sixtyFiles = Array.from({ length: 60 }, (_, i) => ({ path: `f${i}.ts`, kind: 'modified', additions: 1, deletions: 0 }));

beforeEach(() => {
  checkpoint.captureCheckpoint.mockReset().mockReturnValue(Effect.succeed(undefined));
  checkpoint.listCheckpoints.mockReset().mockReturnValue(Effect.succeed(['turn-a', 'turn-b']));
  checkpoint.diffCheckpointFiles.mockReset().mockReturnValue(Effect.succeed(sixtyFiles));
  gitDirFs.findGitToplevel.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('startCheckpointCaptureOnActivity file cap (PAN-6483)', () => {
  it('appends 50 of 60 files with totalFiles 60 and filesTruncated true', async () => {
    const h = harness();
    h.fire();
    await vi.waitFor(() => expect(h.store.appendAsync).toHaveBeenCalledTimes(1));
    const event = h.store.appendAsync.mock.calls[0]![0] as { type: string; payload: Record<string, unknown> };
    expect(event.type).toBe('agent.turn_diff_completed');
    expect(event.payload['files']).toEqual(sixtyFiles.slice(0, 50));
    expect(event.payload['totalFiles']).toBe(60);
    expect(event.payload['filesTruncated']).toBe(true);
    h.stop();
  });
});

describe('startCheckpointCaptureOnActivity guards (PAN-6483)', () => {
  it('never captures, and never logs an error, for a workspace outside any git repository', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    gitDirFs.findGitToplevel.mockResolvedValueOnce(null);
    const h = harness();
    h.fire();
    await vi.waitFor(() => expect(gitDirFs.findGitToplevel).toHaveBeenCalledWith('/w'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(checkpoint.captureCheckpoint).not.toHaveBeenCalled();
    expect(h.store.appendAsync).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    h.stop();
  });

  it('does not start a second capture for an agent while the first is still running', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    checkpoint.captureCheckpoint.mockReturnValue(Effect.promise(() => new Promise<void>(() => {})));
    const h = harness();
    h.fire();
    await vi.waitFor(() => expect(checkpoint.captureCheckpoint).toHaveBeenCalledTimes(1));

    vi.advanceTimersByTime(11_000);
    h.fire();
    await vi.waitFor(() => expect(h.getAgentById).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setImmediate(resolve));
    expect(checkpoint.captureCheckpoint).toHaveBeenCalledTimes(1);
    h.stop();
  });
});
