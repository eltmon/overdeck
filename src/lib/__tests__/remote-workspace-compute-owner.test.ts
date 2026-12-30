/**
 * PAN-5841 WI-7: createRemoteWorkspace records the issue as the compute owner
 * of the VM it creates, and a failed owner write never changes the outcome.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  projectRoot: '',
  pushFeatureBranch: vi.fn(),
  recordComputeOwner: vi.fn(),
  createVm: vi.fn(),
  syncAllCredentials: vi.fn(),
  deleteVm: vi.fn(),
}));

vi.mock('../config.js', () => ({
  loadConfigSync: () => ({ remote: { enabled: true } }),
}));

vi.mock('../remote/index.js', () => ({
  createFlyProviderFromConfig: () => ({
    createVm: mocks.createVm,
    syncAllCredentials: mocks.syncAllCredentials,
    deleteVm: mocks.deleteVm,
  }),
}));

vi.mock('../issue-project-path.js', () => ({ issueProjectPath: () => mocks.projectRoot, issueProjectConfig: () => ({ path: mocks.projectRoot }) }));
vi.mock('../issue-home.js', () => ({ requireIssueHome: () => null, requireStartableIssue: () => null, requireIssueProjectPath: () => mocks.projectRoot }));
vi.mock('../projects.js', () => ({
  extractTeamPrefix: () => 'PAN',
  resolveProjectFromIssueSync: () => null,
  getIssuePrefix: () => 'PAN',
}));

vi.mock('../overdeck/feature-branch-push.js', () => ({
  pushFeatureBranch: mocks.pushFeatureBranch,
}));

vi.mock('../costs/compute-events.js', () => ({
  recordComputeOwner: mocks.recordComputeOwner,
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    exec: (_command: string, _options: unknown, callback: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
      callback(null, { stdout: 'https://github.com/x/y.git\n', stderr: '' });
    },
  };
});

import { createRemoteWorkspace } from '../remote-workspace.js';

describe('createRemoteWorkspace records the compute owner (PAN-5841)', () => {
  beforeEach(() => {
    mocks.projectRoot = mkdtempSync(join(tmpdir(), 'remote-workspace-owner-'));
    mocks.pushFeatureBranch.mockReset().mockResolvedValue({ pushed: true });
    mocks.recordComputeOwner.mockReset().mockResolvedValue(undefined);
    mocks.createVm.mockReset().mockReturnValue(Effect.succeed({ name: 'x', status: 'running', machineId: 'm-1' }));
    mocks.syncAllCredentials.mockReset().mockRejectedValue(new Error('credential sync failed'));
    mocks.deleteVm.mockReset().mockReturnValue(Effect.void);
  });

  afterEach(() => {
    rmSync(mocks.projectRoot, { recursive: true, force: true });
  });

  it('records the issue as the owner of the new VM', async () => {
    await expect(createRemoteWorkspace('PAN-9004')).rejects.toThrow(/credential sync failed/);

    expect(mocks.recordComputeOwner).toHaveBeenCalledWith({
      provider: 'fly-machine',
      appName: 'pan-workspaces',
      machineId: 'm-1',
      issueId: 'PAN-9004',
    });
  });

  it('keeps the original provider failure when the owner write fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.recordComputeOwner.mockRejectedValue(new Error('owner write failed'));

    await expect(createRemoteWorkspace('PAN-9004')).rejects.toThrow(/credential sync failed/);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[compute-events]'));
    warn.mockRestore();
  });
});
