import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { planMissing, runSpawnWorkspaceCreate } from '../agents/spawn-workspace-create.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('runSpawnWorkspaceCreate (PAN-5489)', () => {
  it('resolves to the failure message and logs one line naming the issue when the command fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const message = 'Command failed: pan workspace create MIN-1\nHume EVI config setup failed: [hume] API key not found';
    const exec = vi.fn(async () => { throw new Error(message); });

    await expect(runSpawnWorkspaceCreate('MIN-1', '/projects/myn', exec)).resolves.toBe(message);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain('MIN-1');
  });

  it('resolves to null, runs the create command in the project, and logs nothing on success', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exec = vi.fn(async (_command: string, _options: unknown) => ({ stdout: '', stderr: '' }));

    await expect(runSpawnWorkspaceCreate('MIN-1', '/projects/myn', exec)).resolves.toBeNull();

    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0]?.[0]).toBe('pan workspace create MIN-1 --local');
    expect(exec.mock.calls[0]?.[1]).toMatchObject({ cwd: '/projects/myn', timeout: 60000 });
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe('planMissing (PAN-7978)', () => {
  let root: string;
  let projectPath: string;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'pipe' });
  const missing = (issueId = 'PAN-7') => planMissing({ issueId, projectPath, workspacePath: join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`) });
  const writeSpec = (checkout: string) => {
    mkdirSync(join(checkout, '.pan', 'specs'), { recursive: true });
    writeFileSync(join(checkout, '.pan', 'specs', '2026-12-29-PAN-7-a-plan.xbrief.json'), JSON.stringify({ xBRIEFInfo: {}, plan: { id: 'pan-7', status: 'proposed', items: [] } }));
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pan-plan-missing-'));
    projectPath = join(root, 'project');
    git(root, 'init', '--quiet', '--bare', '--initial-branch=main', 'origin.git');
    git(root, 'clone', '--quiet', 'origin.git', 'project');
    git(projectPath, 'commit', '--quiet', '--allow-empty', '-m', 'first');
    git(projectPath, 'push', '--quiet', 'origin', 'HEAD:main');
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('is true when no plan is anywhere, also when the remote cannot be reached', async () => {
    await expect(missing()).resolves.toBe(true);
    rmSync(join(root, 'origin.git'), { recursive: true, force: true });
    await expect(missing()).resolves.toBe(true);
  });

  it('is false for a plan in the main checkout, before any workspace exists', async () => {
    writeSpec(projectPath);
    await expect(missing()).resolves.toBe(false);
  });

  it('is false for a plan that is only on the local feature branch (PAN-8011)', async () => {
    git(projectPath, 'checkout', '--quiet', '-b', 'feature/pan-7');
    writeSpec(projectPath);
    git(projectPath, 'add', '.pan');
    git(projectPath, 'commit', '--quiet', '-m', 'plan');
    git(projectPath, 'checkout', '--quiet', '-');
    await expect(missing()).resolves.toBe(false);
  });

  it('is false for a plan that is only on the feature branch of the remote', async () => {
    git(root, 'clone', '--quiet', 'origin.git', 'planner');
    const planner = join(root, 'planner');
    git(planner, 'checkout', '--quiet', '-b', 'feature/pan-7');
    writeSpec(planner);
    git(planner, 'add', '.pan');
    git(planner, 'commit', '--quiet', '-m', 'plan');
    git(planner, 'push', '--quiet', 'origin', 'feature/pan-7');
    await expect(missing()).resolves.toBe(false);
    await expect(missing('PAN-8')).resolves.toBe(true);
  });
});
