import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const { mockExecAsync, mockCheckDiskFloor, mockReserveDiskFloor, mockEstimateWorkspaceDiskCost, mockEditGitConfig } = vi.hoisted(() => ({
  mockExecAsync: vi.fn().mockResolvedValue({ stdout: '', stderr: '' }),
  mockEditGitConfig: vi.fn().mockResolvedValue(true),
  mockCheckDiskFloor: vi.fn(),
  mockReserveDiskFloor: vi.fn(),
  mockEstimateWorkspaceDiskCost: vi.fn(),
}));

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    exec: vi.fn(),
  };
});

vi.mock('util', async () => {
  const actual = await vi.importActual<typeof import('util')>('util');
  return {
    ...actual,
    promisify: () => mockExecAsync,
  };
});

let mockHomedir = '';

/** Matches both exec shell strings and execFile argv vectors for `git worktree add`. */
const isWorktreeAddCall = (command: unknown, args?: unknown): boolean =>
  (typeof command === 'string' && command.includes('git worktree add'))
  || (command === 'git' && Array.isArray(args) && args[0] === 'worktree' && args[1] === 'add');

/** PAN-6778: stand in for the polyrepo wrapper `git init`, whose `.git` creation checks it made. */
const standInForGitInit = (command: unknown, options?: unknown): void => {
  if (command === 'git init --quiet') mkdirSync(join((options as { cwd: string }).cwd, '.git'), { recursive: true });
};

vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  return {
    ...actual,
    homedir: () => mockHomedir,
  };
});

// checkDiskFloor and reserveDiskFloor read real free space via statfs
// (PAN-4723, PAN-4961): mock both so tests don't fail on CI runners whose /tmp
// has less than the 10 GiB floor. The disk-cost estimator runs real git and
// docker, so it is mocked too.
vi.mock('../../src/lib/disk-floor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/disk-floor.js')>()),
  checkDiskFloor: mockCheckDiskFloor,
  reserveDiskFloor: mockReserveDiskFloor,
}));

// PAN-6734: config writes go through the in-place writer.
vi.mock('../../src/lib/git/config-in-place.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/git/config-in-place.js')>()),
  editGitConfig: mockEditGitConfig,
}));

vi.mock('../../src/lib/workspace/disk-cost.js', () => ({
  estimateWorkspaceDiskCost: mockEstimateWorkspaceDiskCost,
  invalidateWorkspaceDiskCostMemo: vi.fn(),
}));

describe('createWorkspace', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pan-wm-create-test-'));
    mockHomedir = join(tempDir, 'home');
    mkdirSync(mockHomedir);
    mockExecAsync.mockReset();
    mockExecAsync.mockResolvedValue({ stdout: '', stderr: '' });
    mockCheckDiskFloor.mockReset();
    mockCheckDiskFloor.mockResolvedValue(null);
    mockReserveDiskFloor.mockReset();
    mockReserveDiskFloor.mockResolvedValue({ ok: true, reservation: { release: vi.fn(async () => {}) } });
    mockEstimateWorkspaceDiskCost.mockReset();
    mockEstimateWorkspaceDiskCost.mockResolvedValue({ hostBytes: 1, stackBytes: 1, hostSource: 'measured', stackSource: 'measured' });
    vi.resetModules();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('stages metadata-only workspace directories before git worktree add and restores records', async () => {
    const workspacePath = join(tempDir, 'workspaces', 'feature-pan-2050');
    const recordPath = join(workspacePath, '.pan', 'records', 'pan-2050.json');
    mkdirSync(join(workspacePath, '.pan', 'records'), { recursive: true });
    writeFileSync(recordPath, '{"issueId":"PAN-2050"}\n', 'utf8');

    mockExecAsync.mockImplementation(async (command: string, args?: string[]) => {
      if (isWorktreeAddCall(command, args)) {
        expect(existsSync(workspacePath)).toBe(false);
        mkdirSync(workspacePath, { recursive: true });
      }
      return { stdout: '', stderr: '' };
    });

    // PAN-1990 FR-6/AC-4: create.ts now guarantees the workspace row exists
    // before the worktree — it must resolve this project's projects.yaml
    // entry to seed the row rather than skipping silently when unseeded.
    const { registerProject, unregisterProject } = await import('../../src/lib/projects.js');
    registerProject('workspace-manager-test-project', { name: 'Test', path: tempDir });

    try {
      const { createWorkspace } = await import('../../src/lib/workspace-manager.js');
      const result = await createWorkspace({
        projectConfig: {
          name: 'Test',
          path: tempDir,
          package_manager: 'npm',
        },
        featureName: 'pan-2050',
      });

      expect(result.success).toBe(true);
      expect(result.steps).toContain('Staged pre-worktree .pan metadata');
      // execFile argv form (CWE-78 fix, PR #3872 finding 8): the branch is
      // cut from origin/main after a fetch, never interpolated into a shell.
      expect(mockExecAsync).toHaveBeenCalledWith(
        'git',
        ['worktree', 'add', '--no-track', '-b', 'feature/pan-2050', workspacePath, 'origin/main'],
        expect.objectContaining({ cwd: tempDir }),
      );
      expect(mockEditGitConfig).toHaveBeenCalledWith(workspacePath, [{ op: 'set', key: 'branch.feature/pan-2050.remote', value: 'origin' }]);
      expect(mockEditGitConfig).toHaveBeenCalledWith(workspacePath, [{ op: 'set', key: 'branch.feature/pan-2050.merge', value: 'refs/heads/feature/pan-2050' }]);
      expect(readFileSync(recordPath, 'utf8')).toBe('{"issueId":"PAN-2050"}\n');
    } finally {
      unregisterProject('workspace-manager-test-project');
    }
  });

  it('skips the root install when a polyrepo workspace root has no package.json', async () => {
    const workspacePath = join(tempDir, 'workspaces', 'feature-min-1135');

    mockExecAsync.mockImplementation(async (command: string, args?: string[]) => {
      standInForGitInit(command, args);
      if (isWorktreeAddCall(command, args)) {
        const targetPath = Array.isArray(args) ? args[args.length - 2] : workspacePath;
        mkdirSync(targetPath, { recursive: true });
      }
      return { stdout: '', stderr: '' };
    });

    const workspace = {
      type: 'polyrepo' as const,
      repos: [
        { name: 'fe', path: 'frontend' },
        { name: 'api', path: 'api' },
        { name: 'docs', path: 'docs', link_type: 'symlink' as const, readonly: true },
      ],
    };

    const { registerProject, unregisterProject } = await import('../../src/lib/projects.js');
    registerProject('wm-test-polyrepo-skip', { name: 'Test', path: tempDir, package_manager: 'npm', workspace });

    try {
      const { createWorkspace } = await import('../../src/lib/workspace-manager.js');
      const result = await createWorkspace({
        projectConfig: { name: 'Test', path: tempDir, package_manager: 'npm', workspace },
        featureName: 'min-1135',
      });

      expect(result.success).toBe(true);
      expect(result.steps).toContain('No root package.json; skipped root install');
      for (const call of mockExecAsync.mock.calls) {
        const cmd = call[0];
        if (typeof cmd === 'string') {
          expect(cmd).not.toMatch(/^(npm|pnpm|bun) install\b/);
        }
      }

      for (const repoName of ['fe', 'api']) {
        const repoWorkspacePath = join(workspacePath, repoName);
        expect(mockExecAsync).toHaveBeenCalledWith(
          'git',
          ['worktree', 'add', '--no-track', '-b', 'feature/min-1135', repoWorkspacePath, 'origin/main'],
          expect.anything(),
        );
        expect(mockEditGitConfig).toHaveBeenCalledWith(repoWorkspacePath, [{ op: 'set', key: 'branch.feature/min-1135.remote', value: 'origin' }]);
        expect(mockEditGitConfig).toHaveBeenCalledWith(repoWorkspacePath, [{ op: 'set', key: 'branch.feature/min-1135.merge', value: 'refs/heads/feature/min-1135' }]);
      }
      const docsWorkspacePath = join(workspacePath, 'docs');
      expect(mockExecAsync.mock.calls.some(
        ([command, args, options]) => command === 'git'
          && Array.isArray(args)
          && args[0] === 'config'
          && (options as { cwd?: string } | undefined)?.cwd === docsWorkspacePath,
      )).toBe(false);
      expect(mockEditGitConfig.mock.calls.some(([dir]) => dir === docsWorkspacePath)).toBe(false);
    } finally {
      unregisterProject('wm-test-polyrepo-skip');
    }
  });

  it('runs the root install when a monorepo workspace root has a package.json', async () => {
    const workspacePath = join(tempDir, 'workspaces', 'feature-pan-9001');

    mockExecAsync.mockImplementation(async (command: string, args?: string[]) => {
      if (isWorktreeAddCall(command, args)) {
        const targetPath = Array.isArray(args) ? args[args.length - 2] : workspacePath;
        mkdirSync(targetPath, { recursive: true });
        writeFileSync(join(targetPath, 'package.json'), JSON.stringify({ name: 'x', private: true }), 'utf8');
      }
      return { stdout: '', stderr: '' };
    });

    const { registerProject, unregisterProject } = await import('../../src/lib/projects.js');
    registerProject('wm-test-monorepo-install', { name: 'Test', path: tempDir, package_manager: 'npm' });

    try {
      const { createWorkspace } = await import('../../src/lib/workspace-manager.js');
      const result = await createWorkspace({
        projectConfig: { name: 'Test', path: tempDir, package_manager: 'npm' },
        featureName: 'pan-9001',
      });

      expect(result.steps).toContain('Installed dependencies (npm)');
      expect(mockExecAsync).toHaveBeenCalledWith('npm install --no-package-lock', expect.objectContaining({ cwd: workspacePath }));
    } finally {
      unregisterProject('wm-test-monorepo-install');
    }
  });

  it('records the hash of the .env and agent template files it writes (PAN-6006)', async () => {
    const workspacePath = join(tempDir, 'workspaces', 'feature-pan-6006');
    mkdirSync(join(tempDir, 'tpl', '.claude', 'commands'), { recursive: true });
    writeFileSync(join(tempDir, 'tpl', '.mcp.json.template'), '{"name":"{{FEATURE_FOLDER}}"}\n', 'utf8');
    writeFileSync(join(tempDir, 'tpl', '.claude', 'commands', 'work.md'), '# work in {{FEATURE_FOLDER}}\n', 'utf8');
    const workspace = {
      env: { template: 'NAME={{FEATURE_FOLDER}}\n' },
      agent: { template_dir: 'tpl', copy_dirs: ['.claude/commands'] },
    };

    mockExecAsync.mockImplementation(async (command: string, args?: string[]) => {
      if (isWorktreeAddCall(command, args)) mkdirSync(workspacePath, { recursive: true });
      return { stdout: '', stderr: '' };
    });

    const { registerProject, unregisterProject } = await import('../../src/lib/projects.js');
    registerProject('wm-test-written-files', { name: 'Test', path: tempDir, workspace });

    try {
      const { createWorkspace } = await import('../../src/lib/workspace-manager.js');
      await createWorkspace({ projectConfig: { name: 'Test', path: tempDir, workspace }, featureName: 'pan-6006' });

      const sha256 = (file: string) => `sha256:${createHash('sha256').update(readFileSync(join(workspacePath, file))).digest('hex')}`;
      expect(readFileSync(join(workspacePath, '.env'), 'utf8')).toBe('NAME=feature-pan-6006\n');
      expect(JSON.parse(readFileSync(join(workspacePath, '.overdeck', 'written-files.json'), 'utf8'))).toEqual({
        version: 1,
        files: {
          '.env': sha256('.env'),
          '.mcp.json': sha256('.mcp.json'),
          '.claude/commands/work.md': sha256('.claude/commands/work.md'),
        },
      });
    } finally {
      unregisterProject('wm-test-written-files');
    }
  });

  it('fails creation when the root install fails', async () => {
    const workspacePath = join(tempDir, 'workspaces', 'feature-pan-9002');

    mockExecAsync.mockImplementation(async (command: string, args?: string[]) => {
      if (isWorktreeAddCall(command, args)) {
        const targetPath = Array.isArray(args) ? args[args.length - 2] : workspacePath;
        mkdirSync(targetPath, { recursive: true });
        writeFileSync(join(targetPath, 'package.json'), JSON.stringify({ name: 'x', private: true }), 'utf8');
        return { stdout: '', stderr: '' };
      }
      if (command === 'npm install --no-package-lock') {
        throw new Error('npm boom');
      }
      return { stdout: '', stderr: '' };
    });

    const { registerProject, unregisterProject } = await import('../../src/lib/projects.js');
    registerProject('wm-test-monorepo-install-fail', { name: 'Test', path: tempDir, package_manager: 'npm' });

    try {
      const { createWorkspace } = await import('../../src/lib/workspace-manager.js');
      const result = await createWorkspace({
        projectConfig: { name: 'Test', path: tempDir, package_manager: 'npm' },
        featureName: 'pan-9002',
      });

      expect(result.success).toBe(false);
      expect(result.errors.some((e) => e.startsWith('Dependency install failed (npm): npm boom'))).toBe(true);
    } finally {
      unregisterProject('wm-test-monorepo-install-fail');
    }
  });

  it('runs a per-repo install only for repos that set package_manager', async () => {
    const workspacePath = join(tempDir, 'workspaces', 'feature-pan-9010');

    mkdirSync(join(tempDir, 'docs'), { recursive: true });

    mockExecAsync.mockImplementation(async (command: string, args?: string[]) => {
      standInForGitInit(command, args);
      if (isWorktreeAddCall(command, args)) {
        const targetPath = Array.isArray(args) ? args[args.length - 2] : workspacePath;
        mkdirSync(targetPath, { recursive: true });
        writeFileSync(join(targetPath, 'package.json'), JSON.stringify({ name: 'x', private: true }), 'utf8');
      }
      return { stdout: '', stderr: '' };
    });

    const workspace = {
      type: 'polyrepo' as const,
      repos: [
        { name: 'fe', path: 'frontend', package_manager: 'pnpm' as const },
        { name: 'api', path: 'api' },
        { name: 'docs', path: 'docs', link_type: 'symlink' as const, package_manager: 'npm' as const },
      ],
    };

    const { registerProject, unregisterProject } = await import('../../src/lib/projects.js');
    registerProject('wm-test-per-repo-install', { name: 'Test', path: tempDir, package_manager: 'npm', workspace });

    try {
      const { createWorkspace } = await import('../../src/lib/workspace-manager.js');
      const result = await createWorkspace({
        projectConfig: { name: 'Test', path: tempDir, package_manager: 'npm', workspace },
        featureName: 'pan-9010',
      });

      expect(result.success).toBe(true);
      expect(result.steps).toContain('Installed dependencies in fe (pnpm)');

      const installCalls = mockExecAsync.mock.calls.filter(
        ([cmd]) => typeof cmd === 'string' && /^(npm|pnpm|bun) install\b/.test(cmd),
      );
      expect(installCalls).toHaveLength(1);
      expect(installCalls[0][0]).toBe('pnpm install --no-lockfile');
      expect(installCalls[0][1]).toEqual(expect.objectContaining({ cwd: join(workspacePath, 'fe') }));
    } finally {
      unregisterProject('wm-test-per-repo-install');
    }
  });

  it('fails creation when a per-repo install fails', async () => {
    const workspacePath = join(tempDir, 'workspaces', 'feature-pan-9011');

    mockExecAsync.mockImplementation(async (command: string, args?: string[]) => {
      standInForGitInit(command, args);
      if (isWorktreeAddCall(command, args)) {
        const targetPath = Array.isArray(args) ? args[args.length - 2] : workspacePath;
        mkdirSync(targetPath, { recursive: true });
        writeFileSync(join(targetPath, 'package.json'), JSON.stringify({ name: 'x', private: true }), 'utf8');
        return { stdout: '', stderr: '' };
      }
      if (command === 'pnpm install --no-lockfile') {
        throw new Error('pnpm boom');
      }
      return { stdout: '', stderr: '' };
    });

    const workspace = {
      type: 'polyrepo' as const,
      repos: [
        { name: 'fe', path: 'frontend', package_manager: 'pnpm' as const },
      ],
    };

    const { registerProject, unregisterProject } = await import('../../src/lib/projects.js');
    registerProject('wm-test-per-repo-install-fail', { name: 'Test', path: tempDir, package_manager: 'npm', workspace });

    try {
      const { createWorkspace } = await import('../../src/lib/workspace-manager.js');
      const result = await createWorkspace({
        projectConfig: { name: 'Test', path: tempDir, package_manager: 'npm', workspace },
        featureName: 'pan-9011',
      });

      expect(result.success).toBe(false);
      expect(result.errors.some((e) => e.startsWith('Dependency install failed in fe (pnpm): pnpm boom'))).toBe(true);
    } finally {
      unregisterProject('wm-test-per-repo-install-fail');
    }
  });
});

describe('stopWorkspaceDocker', () => {
  let tempDir: string;
  let workspaceDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pan-wm-docker-test-'));
    workspaceDir = join(tempDir, 'workspace');
    mkdirSync(join(workspaceDir, '.devcontainer'), { recursive: true });
    writeFileSync(join(workspaceDir, '.devcontainer', 'docker-compose.devcontainer.yml'), 'services: {}\n', 'utf8');
    mockExecAsync.mockReset();
    mockExecAsync.mockResolvedValue({ stdout: '', stderr: '' });
    vi.resetModules();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('uses the canonical rendered compose project name for teardown', async () => {
    writeFileSync(
      join(workspaceDir, '.devcontainer', 'dev'),
      'FEATURE_FOLDER="feature-pan-1140"\nexport COMPOSE_PROJECT_NAME="overdeck-${FEATURE_FOLDER}"\n',
      'utf8',
    );

    const { stopWorkspaceDocker } = await import('../../src/lib/workspace-manager.js');
    await stopWorkspaceDocker(workspaceDir, 'pan-1140');

    // PAN-3049 security fix: the compose project name is now passed via
    // execFile's argv array (cmd='docker', args=[...]), never interpolated
    // into a shell string, so no declared value can reach a shell.
    const composeCall = mockExecAsync.mock.calls.find(
      ([cmd, args]) => cmd === 'docker' && Array.isArray(args) && args.includes('compose'),
    );
    expect(composeCall).toBeDefined();
    const [, args] = composeCall!;
    expect(args).toEqual(expect.arrayContaining(['-p', 'overdeck-feature-pan-1140', 'down', '--remove-orphans']));
    // PAN-5956: the default stop keeps the stack's named volumes.
    expect(args).not.toContain('-v');
  });

  it('rejects workspace-controlled compose project name mismatches before teardown', async () => {
    writeFileSync(
      join(workspaceDir, '.devcontainer', 'dev'),
      'FEATURE_FOLDER="feature-pan-1140"\nexport COMPOSE_PROJECT_NAME="victim-project"\n',
      'utf8',
    );

    const { stopWorkspaceDocker } = await import('../../src/lib/workspace-manager.js');
    // PAN-3049: the message now comes from the canonical resolver
    // (composeProjectNameForWorkspace), which reports "a name ending in
    // <feature folder>" rather than one exact expected literal.
    await expect(stopWorkspaceDocker(workspaceDir, 'pan-1140')).rejects.toThrow(
      'declares COMPOSE_PROJECT_NAME=victim-project, expected a name ending in feature-pan-1140',
    );
    // The resolver throws before any Docker command is issued at all.
    expect(mockExecAsync).not.toHaveBeenCalled();
  });
});
