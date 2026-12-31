/**
 * PAN-8174: `workspace.docker.work_without_containers: true` lets a work agent
 * start on the host when its containers cannot be started. Without it the gate
 * refuses as before, and the low-disk hold refuses with or without it.
 */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  permission: undefined as unknown,
  diskHold: null as string | null,
  rebuild: vi.fn(),
  emit: vi.fn(),
  finalFailure: vi.fn(async () => true),
}));

vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  resolveProjectFromIssueSync: () => ({ projectKey: 'fixture', projectPath: '/repo/fixture' }),
  getProjectSync: () => ({ name: 'fixture', path: '/repo/fixture', workspace: { docker: { work_without_containers: mocks.permission } } }),
}));
vi.mock('../../issue-home.js', () => ({ assertTicketStartable: () => {}, requireIssueHome: () => {} }));
vi.mock('../../activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../activity-logger.js')>()),
  emitActivityEntry: mocks.emit,
  emitFinalFailure: mocks.finalFailure,
}));
vi.mock('../../workspace/stack-health.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workspace/stack-health.js')>()),
  getWorkspaceStackHealth: () => Effect.succeed({ healthy: false, reasons: ['No Docker containers found'], lastObserved: '' }),
}));
vi.mock('../../workspace/stack-restore.js', () => ({
  restoreReclaimedStackForSpawn: async () => undefined,
  ensureUiContainersRunning: async () => ({ kind: 'none' }),
}));
vi.mock('../../workspace/disk-cost.js', () => ({ resolveIssueStackDiskHold: async () => mocks.diskHold }));
vi.mock('../../workspace/rebuild-stack.js', () => ({ rebuildWorkspaceStack: mocks.rebuild }));
vi.mock('../../cloister/pr-facts.js', () => ({ getPrFacts: async () => ({ changesRequested: false }) }));

import { assertWorkspaceStackHealthyForSpawn } from '../workspace-stack-spawn-gate.js';

const start = (issueId: string) => assertWorkspaceStackHealthyForSpawn(issueId, 'work');
const fallbacks = () => mocks.emit.mock.calls.map(([entry]) => entry.message).filter((message) => message.startsWith('agent-spawn-host-fallback'));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-12-30T00:00:00.000Z'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  mocks.permission = true;
  mocks.diskHold = null;
  mocks.emit.mockClear();
  mocks.finalFailure.mockClear();
  mocks.rebuild.mockReset().mockReturnValue(Effect.succeed({ success: false, error: 'compose up failed' }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a work start whose containers cannot be started (PAN-8174)', () => {
  it('goes on after a failed rebuild, on cooldown and after three attempts, and says so once', async () => {
    await start('PAN-81741');
    await start('PAN-81741'); // on cooldown
    expect(mocks.rebuild).toHaveBeenCalledTimes(1);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      await start('PAN-81741');
    }
    expect(mocks.rebuild).toHaveBeenCalledTimes(3); // the last start found the attempts spent
    expect(fallbacks()).toEqual(['agent-spawn-host-fallback: PAN-81741']);
    expect(mocks.finalFailure).not.toHaveBeenCalled();
  });

  it.each([undefined, false, 'true', 1])('is refused when the setting is %j', async (permission) => {
    mocks.permission = permission;
    await expect(start(`PAN-81742${String(permission).length}`)).rejects.toThrow('Automatic rebuild failed: compose up failed');
    expect(fallbacks()).toEqual([]);
  });

  it('is refused on a low disk, whatever the setting says', async () => {
    mocks.diskHold = 'Disk low: only 2.0 GiB free';
    await expect(start('PAN-81743')).rejects.toThrow('Disk low');
    expect(mocks.rebuild).not.toHaveBeenCalled();
    expect(fallbacks()).toEqual([]);
  });

  it('is refused on a low disk also on cooldown and after three attempts', async () => {
    const refused = async () => {
      mocks.diskHold = 'Disk low: only 2.0 GiB free';
      await expect(start('PAN-81744')).rejects.toThrow('Disk low');
      mocks.diskHold = null;
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await start('PAN-81744');
      await refused(); // on cooldown, then with the attempts spent
      await vi.advanceTimersByTimeAsync(16 * 60_000);
    }
    await refused();
    expect(mocks.rebuild).toHaveBeenCalledTimes(3);
  });
});
