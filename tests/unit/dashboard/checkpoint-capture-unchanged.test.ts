/** PAN-5972: agent activity takes a checkpoint only when the working tree changed. Every step is a mock: no disk, no git. */
import { Effect } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  captureCheckpoint: vi.fn(),
  listCheckpoints: vi.fn(),
  workingTreeStamp: vi.fn<(toplevel: string) => Promise<string | null>>(),
}));
vi.mock('../../../src/lib/checkpoint/checkpoint-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/checkpoint/checkpoint-manager.js')>()),
  captureCheckpoint: mocks.captureCheckpoint,
  listCheckpoints: mocks.listCheckpoints,
  isCheckpointTargetDisabled: () => false,
}));
vi.mock('../../../src/lib/checkpoint/working-tree-stamp.js', () => ({ workingTreeStamp: mocks.workingTreeStamp }));
vi.mock('../../../src/lib/git/folder-git.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/git/folder-git.js')>()),
  findFolderToplevel: async (dir: string) => dir,
}));

import { startCheckpointCaptureOnActivity } from '../../../src/dashboard/server/services/domain-services.js';

let fire: () => void;
let stop: () => void;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  mocks.captureCheckpoint.mockReset().mockReturnValue(Effect.succeed(undefined));
  mocks.listCheckpoints.mockReset().mockReturnValue(Effect.succeed(['turn-a']));
  mocks.workingTreeStamp.mockReset();
  const store = {
    subscribe: (listener: (event: unknown) => void) => {
      fire = () => listener({ type: 'agent.activity_changed', payload: { agentId: 'agent-pan-5972' } });
      return () => {};
    },
    appendAsync: vi.fn(async () => 0),
  };
  stop = startCheckpointCaptureOnActivity(store as never, async () => ({ status: 'running', workspace: '/w' }));
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Activity 11 s after the last one, with the working tree at `stamp`; settled when it returns. */
async function activity(stamp: string | null): Promise<void> {
  mocks.workingTreeStamp.mockResolvedValueOnce(stamp);
  vi.advanceTimersByTime(11_000);
  fire();
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

it('takes no checkpoint until the tree changes, and always takes one when it cannot tell', async () => {
  await activity('a');
  await activity('a');
  await activity('a');
  expect(mocks.captureCheckpoint).toHaveBeenCalledTimes(1);
  expect(mocks.listCheckpoints).toHaveBeenCalledTimes(1);

  await activity('b');
  expect(mocks.captureCheckpoint).toHaveBeenCalledTimes(2);
  await activity(null);
  await activity(null);
  expect(mocks.captureCheckpoint).toHaveBeenCalledTimes(4);
});

it('tries again after a checkpoint that failed', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.captureCheckpoint.mockReturnValueOnce(Effect.fail(new Error('git add failed')));
  await activity('a');
  await activity('a');
  expect(mocks.captureCheckpoint).toHaveBeenCalledTimes(2);
});
