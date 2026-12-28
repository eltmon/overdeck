/**
 * PAN-6991: `resolveFinalizeTarget` must find a workspace spec in a folder
 * that is not named `feature-<issue>`, taking the issue from `--issue` or
 * `plan.id`, and refuse whenever two sources disagree. `canPromoteFrom` must
 * tell finalize whether promotion (which always reads the issue-named
 * folder) can read the resolved workspace.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

vi.mock('../../../src/lib/workspace-manager/issue-members.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/lib/workspace-manager/issue-members.js')>();
  return { ...actual, resolveIssueHome: vi.fn() };
});

import { canPromoteFrom, resolveFinalizeTarget } from '../../../src/cli/commands/plan-finalize-target.js';
import { resolveIssueHome } from '../../../src/lib/workspace-manager/issue-members.js';

const tmpDirs: string[] = [];

async function makeTmpRoot(): Promise<string> {
  const root = await mktmp();
  return root;
}

async function mktmp(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'plan-finalize-target-'));
  tmpDirs.push(root);
  return root;
}

async function writeSpec(dir: string, planId: string): Promise<void> {
  await mkdir(join(dir, '.overdeck'), { recursive: true });
  const doc = {
    xBRIEFInfo: { version: '0.5', created: '2026-01-01T00:00:00Z' },
    plan: { id: planId, title: 'Plan', status: 'proposed', items: [] },
  };
  await writeFile(join(dir, '.overdeck', 'spec.vbrief.json'), JSON.stringify(doc), 'utf8');
}

async function writeRawSpec(dir: string, raw: string): Promise<void> {
  await mkdir(join(dir, '.overdeck'), { recursive: true });
  await writeFile(join(dir, '.overdeck', 'spec.vbrief.json'), raw, 'utf8');
}

afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(tmpDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('resolveFinalizeTarget', () => {
  it('an unnamed folder with plan.id and no --issue resolves from plan.id', async () => {
    const root = await makeTmpRoot();
    const custom = join(root, 'custom');
    await writeSpec(custom, 'pan-6991');

    const target = resolveFinalizeTarget(custom);

    expect(target).toMatchObject({ ok: true, workspacePath: custom, issueId: 'PAN-6991' });
  });

  it('resolves the workspace of a Rally issue, and refuses another one (PAN-6605)', async () => {
    const workspace = join(await makeTmpRoot(), 'workspaces', 'feature-us100');
    await writeSpec(workspace, 'us100');

    expect(resolveFinalizeTarget(workspace, 'US100')).toMatchObject({ ok: true, workspacePath: workspace, issueId: 'US100' });
    expect(resolveFinalizeTarget(workspace, 'DE100')).toMatchObject({ ok: false });
    expect(resolveFinalizeTarget(workspace, 'US100-')).toMatchObject({ ok: false, error: expect.stringContaining('is not an issue ID') });
  });

  it('starting deep inside an unnamed folder walks up to the folder holding the spec', async () => {
    const root = await makeTmpRoot();
    const custom = join(root, 'custom');
    const start = join(custom, 'deep', 'x');
    await writeSpec(custom, 'pan-6991');
    await mkdir(start, { recursive: true });

    const target = resolveFinalizeTarget(start);

    expect(target).toMatchObject({ ok: true, workspacePath: custom, issueId: 'PAN-6991' });
  });

  it('an unnamed folder whose plan.id is not an issue ID resolves from --issue', async () => {
    const root = await makeTmpRoot();
    const custom = join(root, 'custom');
    await writeSpec(custom, 'my-plan');

    const target = resolveFinalizeTarget(custom, 'PAN-7');

    expect(target).toMatchObject({ ok: true, workspacePath: custom, issueId: 'PAN-7' });
  });

  it('an unnamed folder whose plan.id is not an issue ID and no --issue is refused, naming --issue', async () => {
    const root = await makeTmpRoot();
    const custom = join(root, 'custom');
    await writeSpec(custom, 'my-plan');

    const target = resolveFinalizeTarget(custom);

    expect(target.ok).toBe(false);
    expect((target as { error: string }).error).toContain("can't tell which issue it belongs to");
    expect((target as { error: string }).error).toContain('--issue');
  });

  it('an unnamed folder where --issue disagrees with plan.id is refused, naming both', async () => {
    const root = await makeTmpRoot();
    const custom = join(root, 'custom');
    await writeSpec(custom, 'pan-6991');

    const target = resolveFinalizeTarget(custom, 'PAN-2');

    expect(target.ok).toBe(false);
    const error = (target as { error: string }).error;
    expect(error).toContain('PAN-2');
    expect(error).toContain('PAN-6991');
  });

  it('an unnamed folder whose spec cannot be parsed is refused, naming the read failure', async () => {
    const root = await makeTmpRoot();
    const custom = join(root, 'custom');
    await writeRawSpec(custom, '{');

    const target = resolveFinalizeTarget(custom);

    expect(target.ok).toBe(false);
    expect((target as { error: string }).error).toContain('could not be read');
  });

  it('starting deep inside an issue-named folder walks up to it and resolves from the folder name', async () => {
    const root = await makeTmpRoot();
    const workspace = join(root, 'feature-pan-1');
    const start = join(workspace, 'sub');
    await writeSpec(workspace, 'pan-1');
    await mkdir(start, { recursive: true });

    const target = resolveFinalizeTarget(start);

    expect(target).toMatchObject({ ok: true, workspacePath: workspace, issueId: 'PAN-1' });
  });

  it('an issue-named folder where --issue disagrees with the folder name is refused, naming both', async () => {
    const root = await makeTmpRoot();
    const workspace = join(root, 'feature-pan-1');
    await writeSpec(workspace, 'pan-1');

    const target = resolveFinalizeTarget(workspace, 'PAN-2');

    expect(target.ok).toBe(false);
    const error = (target as { error: string }).error;
    expect(error).toContain('PAN-2');
    expect(error).toContain('PAN-1');
  });

  it('an issue-named folder whose plan.id belongs to another issue is refused, telling the caller to fix plan.id', async () => {
    const root = await makeTmpRoot();
    const workspace = join(root, 'feature-pan-2');
    await writeSpec(workspace, 'pan-9');

    const target = resolveFinalizeTarget(workspace);

    expect(target.ok).toBe(false);
    expect((target as { error: string }).error).toContain('fix plan.id');
  });

  it('an issue-named folder with no spec of its own is refused even when its parent holds one', async () => {
    const root = await makeTmpRoot();
    await writeSpec(root, 'pan-6991');
    const workspace = join(root, 'feature-pan-3');
    await mkdir(workspace, { recursive: true });

    const target = resolveFinalizeTarget(workspace);

    expect(target.ok).toBe(false);
    expect((target as { error: string }).error).toContain('No workspace spec found');
  });

  it('a malformed --issue value is refused, naming it as not an issue ID', async () => {
    const root = await makeTmpRoot();
    const custom = join(root, 'custom');
    await writeSpec(custom, 'pan-6991');

    const target = resolveFinalizeTarget(custom, '../x');

    expect(target.ok).toBe(false);
    expect((target as { error: string }).error).toContain('is not an issue ID');
  });
});

describe('canPromoteFrom', () => {
  it('an issue-named folder can be promoted from', async () => {
    const root = await makeTmpRoot();
    const workspace = join(root, 'feature-pan-6991');
    await mkdir(workspace, { recursive: true });

    expect(canPromoteFrom(workspace, 'PAN-6991')).toBe(true);
  });

  it('an unrelated unnamed folder cannot be promoted from', async () => {
    const root = await makeTmpRoot();
    const custom = join(root, 'custom');
    await mkdir(custom, { recursive: true });
    vi.mocked(resolveIssueHome).mockReturnValue({
      key: 'overdeck',
      config: { path: join(root, 'other-project') } as never,
    });

    expect(canPromoteFrom(custom, 'PAN-6991')).toBe(false);
  });

  it('an unnamed folder that the project workspaces/feature-<issue> symlink points to can be promoted from', async () => {
    const root = await makeTmpRoot();
    const projectPath = join(root, 'project');
    const target = join(root, 'elsewhere', 'my-worktree');
    await mkdir(target, { recursive: true });
    await mkdir(join(projectPath, 'workspaces'), { recursive: true });
    await symlink(target, join(projectPath, 'workspaces', 'feature-pan-6991'), 'dir');
    vi.mocked(resolveIssueHome).mockReturnValue({
      key: 'overdeck',
      config: { path: projectPath } as never,
    });

    expect(canPromoteFrom(target, 'PAN-6991')).toBe(true);
  });

  it('an unknown project cannot be promoted from', async () => {
    const root = await makeTmpRoot();
    const custom = join(root, 'custom');
    await mkdir(custom, { recursive: true });
    vi.mocked(resolveIssueHome).mockImplementation(() => {
      throw new Error('no registered project owns its issue prefix');
    });

    expect(canPromoteFrom(custom, 'PAN-6991')).toBe(false);
  });
});
