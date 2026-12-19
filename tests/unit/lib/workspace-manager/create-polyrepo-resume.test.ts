import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../helpers/overdeck-test-db.js';

const {
  mockExecAsync,
  mockCheckDiskFloor,
  mockReserveDiskFloor,
  mockEstimateWorkspaceDiskCost,
  mockCreateHumeConfig,
  mockAddTunnelIngress,
} = vi.hoisted(() => ({
  mockExecAsync: vi.fn().mockResolvedValue({ stdout: '', stderr: '' }),
  mockCheckDiskFloor: vi.fn(),
  mockReserveDiskFloor: vi.fn(),
  mockEstimateWorkspaceDiskCost: vi.fn(),
  mockCreateHumeConfig: vi.fn(),
  mockAddTunnelIngress: vi.fn(),
}));

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return { ...actual, exec: vi.fn() };
});

vi.mock('util', async () => {
  const actual = await vi.importActual<typeof import('util')>('util');
  return { ...actual, promisify: () => mockExecAsync };
});

// checkDiskFloor and reserveDiskFloor read real free space via statfs
// (PAN-4723, PAN-4961): mock both so tests don't fail on CI runners whose /tmp
// has less than the 10 GiB floor. The disk-cost estimator runs real git and
// docker, so it is mocked too.
vi.mock('../../../../src/lib/disk-floor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/disk-floor.js')>()),
  checkDiskFloor: mockCheckDiskFloor,
  reserveDiskFloor: mockReserveDiskFloor,
}));

vi.mock('../../../../src/lib/workspace/disk-cost.js', () => ({
  estimateWorkspaceDiskCost: mockEstimateWorkspaceDiskCost,
  invalidateWorkspaceDiskCostMemo: vi.fn(),
}));

// PAN-5489: the Hume and tunnel steps call external APIs; stand in for them.
vi.mock('../../../../src/lib/hume.js', () => ({
  createHumeConfig: mockCreateHumeConfig,
  deleteHumeConfig: vi.fn(),
}));

vi.mock('../../../../src/lib/tunnel.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/tunnel.js')>()),
  addTunnelIngress: mockAddTunnelIngress,
}));

const isWorktreeAddCall = (command: unknown, args?: unknown): boolean =>
  (command === 'git' && Array.isArray(args) && args[0] === 'worktree' && args[1] === 'add');

import { createWorkspace } from '../../../../src/lib/workspace-manager/create.js';
import {
  isWorkspaceSetupIncomplete,
  workspaceNeedsSetup,
} from '../../../../src/lib/workspace-manager/setup-marker.js';
import { upsertProjectFromConfig } from '../../../../src/lib/workspaces/writer.js';

let odb: OverdeckTestDb;
let tempDir: string;
let workspacePath: string;
let failRepoB: boolean;

const projectConfig = () => ({
  name: 'Test',
  path: tempDir,
  workspace: {
    workspaces_dir: 'workspaces',
    type: 'polyrepo' as const,
    repos: [
      { name: 'repo-a', path: 'repo-a' },
      { name: 'repo-b', path: 'repo-b' },
    ],
    docker: { compose_template: 'devcontainer-template' },
  },
});

beforeEach(() => {
  odb = setupOverdeckTestDb();
  tempDir = mkdtempSync(join(tmpdir(), 'pan-6135-polyrepo-resume-'));
  // Temp HOME: preTrustDirectory and the skills merge write under it.
  vi.stubEnv('HOME', join(tempDir, 'home'));
  mkdirSync(join(tempDir, 'home'), { recursive: true });
  workspacePath = join(tempDir, 'workspaces', 'feature-pan-6135');
  failRepoB = false;
  upsertProjectFromConfig('test-project', projectConfig());

  mkdirSync(join(tempDir, 'devcontainer-template'), { recursive: true });
  writeFileSync(join(tempDir, 'devcontainer-template', 'dev'), '#!/bin/sh\necho dev\n');

  mockExecAsync.mockReset();
  mockCheckDiskFloor.mockReset();
  mockCheckDiskFloor.mockResolvedValue(null);
  mockReserveDiskFloor.mockReset();
  mockReserveDiskFloor.mockResolvedValue({ ok: true, reservation: { release: vi.fn(async () => {}) } });
  mockEstimateWorkspaceDiskCost.mockReset();
  mockEstimateWorkspaceDiskCost.mockResolvedValue({ hostBytes: 1, stackBytes: 1, hostSource: 'measured', stackSource: 'measured' });
  mockExecAsync.mockImplementation(async (command: string, args?: string[] | { cwd: string }) => {
    if (isWorktreeAddCall(command, args)) {
      const argv = args as string[];
      const targetPath = argv[argv.length - 2];
      if (failRepoB && targetPath.endsWith('repo-b')) {
        throw new Error('git worktree add failed for repo-b');
      }
      mkdirSync(targetPath, { recursive: true });
      writeFileSync(join(targetPath, '.git'), 'gitdir: elsewhere\n');
    }
    if (command === 'git init --quiet') {
      mkdirSync(join((args as unknown as { cwd: string }).cwd, '.git'), { recursive: true });
    }
    return { stdout: '', stderr: '' };
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  teardownOverdeckTestDb(odb);
  rmSync(tempDir, { recursive: true, force: true });
});

const worktreeAddCalls = () => mockExecAsync.mock.calls.filter(([c, a]) => isWorktreeAddCall(c, a));

describe('createWorkspace: a polyrepo wrapper marks itself unfinished before any member (PAN-6135)', () => {
  it('a member failure leaves the wrapper marked setup-incomplete', async () => {
    failRepoB = true;

    const result = await createWorkspace({ projectConfig: projectConfig(), featureName: 'pan-6135' });

    expect(result.success).toBe(false);
    expect(result.errors.join(' ')).toContain('repo-b');
    expect(existsSync(join(workspacePath, 'repo-a'))).toBe(true);
    expect(isWorkspaceSetupIncomplete(workspacePath)).toBe(true);
    expect(workspaceNeedsSetup(workspacePath)).toBe(true);
  });

  it('a retry creates the missing member and finishes the setup', async () => {
    failRepoB = true;
    await createWorkspace({ projectConfig: projectConfig(), featureName: 'pan-6135' });

    failRepoB = false;
    mockExecAsync.mockClear();
    const retry = await createWorkspace({ projectConfig: projectConfig(), featureName: 'pan-6135' });

    expect(retry.success).toBe(true);
    expect(retry.errors.join(' ')).not.toContain('already exists');
    const gitignore = readFileSync(join(workspacePath, '.gitignore'), 'utf-8');
    expect(gitignore).toContain('repo-a/');
    expect(gitignore).toContain('repo-b/');
    expect(lstatSync(join(workspacePath, 'dev')).isSymbolicLink()).toBe(true);
    expect(isWorkspaceSetupIncomplete(workspacePath)).toBe(false);
    const retryWorktreeAdds = worktreeAddCalls().filter(([, a]) => {
      const argv = a as string[];
      return argv[argv.length - 2].endsWith('repo-b');
    });
    expect(retryWorktreeAdds).toHaveLength(1);
  });

  it('a retry replaces an empty member directory', async () => {
    failRepoB = true;
    await createWorkspace({ projectConfig: projectConfig(), featureName: 'pan-6135' });
    mkdirSync(join(workspacePath, 'repo-b'), { recursive: true });

    failRepoB = false;
    const retry = await createWorkspace({ projectConfig: projectConfig(), featureName: 'pan-6135' });

    expect(retry.success).toBe(true);
    expect(existsSync(join(workspacePath, 'repo-b', '.git'))).toBe(true);
  });

  it('a retry refuses a member directory that is not a worktree', async () => {
    failRepoB = true;
    await createWorkspace({ projectConfig: projectConfig(), featureName: 'pan-6135' });
    mkdirSync(join(workspacePath, 'repo-b'), { recursive: true });
    writeFileSync(join(workspacePath, 'repo-b', 'stray.txt'), 'not a worktree');

    const retry = await createWorkspace({ projectConfig: projectConfig(), featureName: 'pan-6135' });

    expect(retry.success).toBe(false);
    expect(retry.errors.join(' ')).toContain('repo-b');
    expect(retry.errors.join(' ')).toContain('is not a git worktree');
    expect(isWorkspaceSetupIncomplete(workspacePath)).toBe(true);
  });
});
