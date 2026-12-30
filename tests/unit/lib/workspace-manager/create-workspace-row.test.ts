import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../helpers/overdeck-test-db.js';

const { mockExecAsync, mockCheckDiskFloor, mockReserveDiskFloor, mockEstimateWorkspaceDiskCost, mockEditGitConfig } = vi.hoisted(() => ({
  mockExecAsync: vi.fn().mockResolvedValue({ stdout: '', stderr: '' }),
  mockEditGitConfig: vi.fn().mockResolvedValue(true),
  mockCheckDiskFloor: vi.fn(),
  mockReserveDiskFloor: vi.fn(),
  mockEstimateWorkspaceDiskCost: vi.fn(),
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

// PAN-6734: the upstream is set through the in-place config writer, which would otherwise run the
// faked git above against a worktree that was never created.
vi.mock('../../../../src/lib/git/config-in-place.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/git/config-in-place.js')>()),
  editGitConfig: mockEditGitConfig,
}));

vi.mock('../../../../src/lib/workspace/disk-cost.js', () => ({
  estimateWorkspaceDiskCost: mockEstimateWorkspaceDiskCost,
  invalidateWorkspaceDiskCostMemo: vi.fn(),
}));


/** Matches both exec shell strings and execFile argv vectors for `git worktree add`. */
const isWorktreeAddCall = (command: unknown, args?: unknown): boolean =>
  (typeof command === 'string' && command.includes('git worktree add'))
  || (command === 'git' && Array.isArray(args) && args[0] === 'worktree' && args[1] === 'add');

import { createWorkspace } from '../../../../src/lib/workspace-manager/create.js';
import { getWorkspaceForIssue, getProjectByPath } from '../../../../src/lib/workspaces/resolver.js';
import { upsertProjectFromConfig } from '../../../../src/lib/workspaces/writer.js';
import { registerProject, unregisterProject } from '../../../../src/lib/projects.js';

let odb: OverdeckTestDb;
let tempDir: string;

beforeEach(() => {
  odb = setupOverdeckTestDb();
  tempDir = mkdtempSync(join(tmpdir(), 'pan-1990-create-row-'));
  mockExecAsync.mockReset();
  mockExecAsync.mockResolvedValue({ stdout: '', stderr: '' });
  mockCheckDiskFloor.mockReset();
  mockCheckDiskFloor.mockResolvedValue(null);
  mockReserveDiskFloor.mockReset();
  mockReserveDiskFloor.mockResolvedValue({ ok: true, reservation: { release: vi.fn(async () => {}) } });
  mockEstimateWorkspaceDiskCost.mockReset();
  mockEstimateWorkspaceDiskCost.mockResolvedValue({ hostBytes: 1, stackBytes: 1, hostSource: 'measured', stackSource: 'measured' });
}, 20_000); // The first setup builds a database on disk, which is slow on a busy machine.

afterEach(() => {
  teardownOverdeckTestDb(odb);
  rmSync(tempDir, { recursive: true, force: true });
});

describe('createWorkspace: workspace row creation (PAN-1990)', () => {
  it('creates a kind=issue row via the writer before the worktree directory exists', async () => {
    upsertProjectFromConfig('test-project', { name: 'Test', path: tempDir });

    let rowExistedDuringWorktreeAdd: boolean | null = null;
    mockExecAsync.mockImplementation(async (command: string, args?: string[]) => {
      if (isWorktreeAddCall(command, args)) {
        rowExistedDuringWorktreeAdd = getWorkspaceForIssue('PAN-2050') !== null;
      }
      return { stdout: '', stderr: '' };
    });

    const result = await createWorkspace({
      projectConfig: { name: 'Test', path: tempDir },
      featureName: 'pan-2050',
    });

    expect(result.success).toBe(true);
    expect(rowExistedDuringWorktreeAdd).toBe(true);
    expect(mockReserveDiskFloor).toHaveBeenCalledWith(expect.objectContaining({ path: tempDir, label: 'workspace:pan-2050' }));

    const row = getWorkspaceForIssue('PAN-2050');
    expect(row?.kind).toBe('issue');
    expect(row?.branchName).toBe('feature/pan-2050');
    expect(row?.path).toBe(join(tempDir, 'workspaces', 'feature-pan-2050'));
  });

  it('refuses before creating the row or running git when disk admission refuses (PAN-4723, PAN-4961)', async () => {
    upsertProjectFromConfig('test-project', { name: 'Test', path: tempDir });
    mockReserveDiskFloor.mockResolvedValue({ ok: false, error: 'Disk low — new workspace starts are held: only 1.0 GiB free on the filesystem holding ' + tempDir + '; the safety floor is 10.0 GiB. Free disk space (see /resources) and retry.' });

    const result = await createWorkspace({
      projectConfig: { name: 'Test', path: tempDir },
      featureName: 'pan-4723',
    });

    expect(result.success).toBe(false);
    expect(result.errors.join(' ')).toContain('only 1.0 GiB free');
    expect(getWorkspaceForIssue('PAN-4723')).toBeNull();
    expect(mockExecAsync).not.toHaveBeenCalled();
  });

  it('reuses an existing row for the same issue and creates no duplicates', async () => {
    upsertProjectFromConfig('test-project', { name: 'Test', path: tempDir });

    await createWorkspace({
      projectConfig: { name: 'Test', path: tempDir },
      featureName: 'pan-3000',
    });
    const firstRowId = getWorkspaceForIssue('PAN-3000')?.id;
    expect(firstRowId).toBeDefined();

    // Simulate the workspace already existing on disk and being re-created
    // (e.g. a retried `pan start`) by clearing the mocked side effects only —
    // the row itself should be reused, not duplicated.
    await createWorkspace({
      projectConfig: { name: 'Test', path: tempDir },
      featureName: 'pan-3000',
    }).catch(() => undefined); // second call may fail at the "already exists" guard; that's fine

    const rows = odb.raw().prepare(
      `SELECT COUNT(*) as c FROM workspaces WHERE issue_id = 'PAN-3000'`,
    ).get() as { c: number };
    expect(rows.c).toBe(1);
  });

  it('stores who made the workspace once, and never takes it from the environment (PAN-7582)', async () => {
    upsertProjectFromConfig('test-project', { name: 'Test', path: tempDir });
    vi.stubEnv('OVERDECK_AGENT_ID', 'conv-server');
    const create = (featureName: string, createdBy?: string) =>
      createWorkspace({ projectConfig: { name: 'Test', path: tempDir }, featureName, createdBy }).catch(() => undefined);
    const creatorOf = (issueId: string) =>
      odb.raw().prepare('SELECT created_by FROM workspaces WHERE issue_id = ?').all(issueId);
    try {
      await create('pan-3001', 'conv-first');
      expect(creatorOf('PAN-3001')).toEqual([{ created_by: 'conv-first' }]);
      await create('pan-3001', 'conv-second');
      expect(creatorOf('PAN-3001')).toEqual([{ created_by: 'conv-first' }]);

      await create('pan-3002');
      await create('pan-3002', 'conv-second');
      expect(creatorOf('PAN-3002')).toEqual([{ created_by: null }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('seeds the project row from projects.yaml when boot-seeding has not run yet, then creates the workspace row (FR-6/AC-4)', async () => {
    // Registered in projects.yaml (registerProject) but deliberately NOT
    // upserted into the DB — simulates a project the dashboard hasn't
    // boot-seeded against yet.
    registerProject('pan-4000-project', { name: 'Unseeded', path: tempDir });
    try {
      expect(getProjectByPath(tempDir)).toBeNull();

      let rowExistedDuringWorktreeAdd: boolean | null = null;
      mockExecAsync.mockImplementation(async (command: string, args?: string[]) => {
        if (isWorktreeAddCall(command, args)) {
          rowExistedDuringWorktreeAdd = getWorkspaceForIssue('PAN-4000') !== null;
        }
        return { stdout: '', stderr: '' };
      });

      const result = await createWorkspace({
        projectConfig: { name: 'Unseeded', path: tempDir },
        featureName: 'pan-4000',
      });

      expect(result.success).toBe(true);
      expect(rowExistedDuringWorktreeAdd).toBe(true);
      expect(getWorkspaceForIssue('PAN-4000')?.kind).toBe('issue');
    } finally {
      unregisterProject('pan-4000-project');
    }
  });

  it('fails workspace creation (never reaching worktree creation) when the project has no projects.yaml entry at all (FR-6/AC-4)', async () => {
    // Deliberately skip both upsertProjectFromConfig and registerProject.
    const result = await createWorkspace({
      projectConfig: { name: 'Unregistered', path: tempDir },
      featureName: 'pan-4001',
    });

    expect(result.success).toBe(false);
    expect(result.errors.join(' ')).toContain('No projects.yaml entry found');
    expect(getWorkspaceForIssue('PAN-4001')).toBeNull();
    expect(mockExecAsync).not.toHaveBeenCalled();
  });

  it('deletes the pre-created workspace row when git worktree add fails (non-blocking review fix)', async () => {
    upsertProjectFromConfig('test-project', { name: 'Test', path: tempDir });
    mockExecAsync.mockImplementation(async (command: string, args?: string[]) => {
      if (isWorktreeAddCall(command, args)) {
        throw new Error('fatal: could not create worktree');
      }
      return { stdout: '', stderr: '' };
    });

    const result = await createWorkspace({
      projectConfig: { name: 'Test', path: tempDir },
      featureName: 'pan-5000',
    });

    expect(result.success).toBe(false);
    // The row created before the worktree attempt must not survive a failure —
    // otherwise the registry advertises a workspace whose path was never created.
    expect(getWorkspaceForIssue('PAN-5000')).toBeNull();
  });

  it('keeps the workspace row when a failure occurs AFTER the worktree already exists on disk (cycle-3 review fix)', async () => {
    upsertProjectFromConfig('test-project', { name: 'Test', path: tempDir });
    mockExecAsync.mockImplementation(async (command: string, args?: string[]) => {
      if (isWorktreeAddCall(command, args)) {
        // Real git isn't run in this mocked harness, so the worktree
        // directory itself must exist for later steps to run inside it.
        const { mkdirSync } = await import('node:fs');
        mkdirSync(join(tempDir, 'workspaces', 'feature-pan-6000'), { recursive: true });
      }
      return { stdout: '', stderr: '' };
    });

    const result = await createWorkspace({
      // An inverted port range (start > end) makes assignPort's search loop
      // never execute, throwing immediately — a real post-worktree failure
      // path (ports/devcontainer/tunnel/Docker) that pushes to result.errors
      // without an early return, exactly the class of bug this fix closes.
      projectConfig: { name: 'Test', path: tempDir, workspace: { workspaces_dir: 'workspaces', ports: { app: { range: [3000, 2999] } } } as any },
      featureName: 'pan-6000',
    });

    expect(result.success).toBe(false);
    expect(result.errors.join(' ')).toContain('Failed to assign app port');
    // The worktree itself was created — deleting the row here would strand
    // the registry blind to a real on-disk worktree until a later boot
    // backfill, and a retry would collide with the existing path.
    expect(getWorkspaceForIssue('PAN-6000')).not.toBeNull();
  });

  it('keeps the workspace row for a partial polyrepo failure (repo A created, repo B fails) (cycle-4 review fix)', async () => {
    upsertProjectFromConfig('test-project', { name: 'Test', path: tempDir });
    mockExecAsync.mockImplementation(async (command: string, args?: string[]) => {
      const mentionsRepoB = String(command).includes('repo-b')
        || (Array.isArray(args) && args.some((a) => String(a).includes('repo-b')));
      if (isWorktreeAddCall(command, args) && mentionsRepoB) {
        throw new Error('fatal: repo-b worktree failed');
      }
      return { stdout: '', stderr: '' };
    });

    const result = await createWorkspace({
      projectConfig: {
        name: 'Test',
        path: tempDir,
        workspace: {
          workspaces_dir: 'workspaces',
          type: 'polyrepo',
          repos: [
            { name: 'repo-a', path: 'repo-a', link_type: 'worktree' },
            { name: 'repo-b', path: 'repo-b', link_type: 'worktree' },
          ],
        },
      } as any,
      featureName: 'pan-7000',
    });

    expect(result.success).toBe(false);
    expect(result.errors.join(' ')).toContain('repo-b');
    // repo-a's worktree (and the polyrepo container directory) are real,
    // on-disk content — deleting the row here would strand the registry
    // blind to them until a later boot backfill, and a retry would collide
    // with the existing non-metadata path.
    expect(getWorkspaceForIssue('PAN-7000')).not.toBeNull();
  });
});

describe('createWorkspace: aborted setup steps report failure (PAN-3905)', () => {
  const cases = [
    {
      step: 'dependency install',
      failsOn: (command: string, _installed: boolean) => command === 'npm install --no-package-lock',
      error: 'Dependency install failed (npm)',
      extraConfig: {},
    },
    {
      step: 'pre-rebase hook install',
      // The worktree step installs the hook too; fail only the reinstall
      // that runs after dependencies are installed.
      failsOn: (command: string, installed: boolean) => installed && command === 'git rev-parse --git-path hooks',
      error: 'Pre-rebase guard install failed',
      extraConfig: {},
    },
    {
      step: 'workspace package build',
      failsOn: (command: string, _installed: boolean) => command === 'build-contracts',
      error: 'Workspace package build failed (packages/contracts)',
      extraConfig: { workspace_packages: [{ path: 'packages/contracts', build_command: 'build-contracts' }] },
    },
  ];

  for (const { step, failsOn, error, extraConfig } of cases) {
    it(`returns success=false when the ${step} fails`, async () => {
      upsertProjectFromConfig('test-project', { name: 'Test', path: tempDir });
      const workspacePath = join(tempDir, 'workspaces', 'feature-pan-3905');
      let installed = false;
      mockExecAsync.mockImplementation(async (command: string, args?: string[]) => {
        if (isWorktreeAddCall(command, args)) {
          const { mkdirSync, writeFileSync } = await import('node:fs');
          mkdirSync(workspacePath, { recursive: true });
          // A real monorepo checkout has a root package.json (PAN-4929: createWorkspace
          // now skips the install entirely when it's missing).
          writeFileSync(join(workspacePath, 'package.json'), JSON.stringify({ name: 'test', private: true }), 'utf8');
        }
        // execFile argv calls (`git rev-parse --git-path hooks`, #6110) match as one command line.
        const commandLine = Array.isArray(args) ? [command, ...args].join(' ') : String(command);
        if (failsOn(commandLine, installed)) throw new Error(`${step} exploded`);
        if (command === 'npm install --no-package-lock') installed = true;
        return { stdout: '', stderr: '' };
      });

      const result = await createWorkspace({
        projectConfig: { name: 'Test', path: tempDir, ...extraConfig } as any,
        featureName: 'pan-3905',
      });

      // A half-set-up workspace must not look ready to callers, which all
      // branch on `success`.
      expect(result.success).toBe(false);
      expect(result.errors.join(' ')).toContain(error);
      expect(result.errors.join(' ')).toContain(`${step} exploded`);
    });
  }
});
