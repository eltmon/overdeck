/** PAN-8021: Git refuses the remote of a stays-local project before any contact. Real git, real repositories. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { commitFile, git, makeMarkerBin, makeRepo, type MarkerBin } from '../../../../tests/helpers/stays-local-repo.js';

const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8021-block-${process.pid}`;
  process.env.OVERDECK_HOME = dir;
  return dir;
});

const { applyGitRepoExecGuard, withoutGitRepoExecGuard } = await import('../../git-repo-exec-guard.js');
const { createWorktree } = await import('../../workspace-manager/worktree-ops.js');
const { createWorkspace } = await import('../../workspace-manager/create.js');
const { withPrivateWorktree } = await import('../private-worktree.js');
const { installStaysLocalBlock, staysLocalGitConfig } = await import('../stays-local-block.js');

let root: string;
let bin: MarkerBin;
let env: NodeJS.ProcessEnv;
let local: string;
let other: string;
const originalPath = process.env.PATH;

/** The environment of a process that started without Overdeck's entries. */
function bare(): NodeJS.ProcessEnv {
  const clean = { ...process.env };
  for (const name of Object.keys(clean)) if (/^(?:GIT_CONFIG_|OVERDECK_GIT_EXEC_GUARD)/.test(name)) delete clean[name];
  return clean;
}

const run = (cwd: string, args: string[], runEnv = env) => spawnSync('git', args, { cwd, env: runEnv, encoding: 'utf8' });
const REMOTE_COMMANDS = [['fetch', 'origin'], ['ls-remote', 'origin'], ['push', 'origin', 'HEAD:refs/heads/x']];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'pan 8021 [block]-'));
  bin = makeMarkerBin(join(root, 'bin'));
  process.env.PATH = `${bin.dir}:${originalPath}`;
  local = makeRepo(join(root, 'local'), 'marker::x');
  // The repository's own config does not win.
  git(local, 'config', 'protocol.allow', 'always');
  git(local, 'worktree', 'add', '-q', '-b', 'side', join(local, 'workspaces', 'side'));
  other = makeRepo(join(root, 'other'), makeRepo(join(root, 'upstream')));
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'projects.yaml'), JSON.stringify({
    projects: {
      local: { name: 'local', path: local, issue_prefix: 'LOC', push_policy: 'never' },
      other: { name: 'other', path: other, issue_prefix: 'OTH' },
      poly: { name: 'poly', path: join(root, 'poly'), issue_prefix: 'POLY', push_policy: 'never', workspace: { type: 'polyrepo', repos: [{ name: 'a', path: 'a' }, { name: 'b', path: 'b' }] } },
    },
  }));
  env = bare();
  installStaysLocalBlock(env);
});

afterAll(() => {
  process.env.PATH = originalPath;
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe('the block of the remote (PAN-8021)', () => {
  it.each(REMOTE_COMMANDS)('refuses git %s in the main folder and in a worktree, and starts no remote helper (never-policy.ac2)', (...args) => {
    for (const cwd of [local, join(local, 'workspaces', 'side')]) {
      const result = run(cwd, args);
      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain('not allowed');
    }
    expect(bin.calls('git-remote-marker')).toEqual([]);
  });

  it('refuses a protocol that the repository allows by its name', () => {
    git(local, 'config', 'protocol.file.allow', 'always');
    expect(run(local, ['fetch', join(root, 'upstream'), 'main']).status).not.toBe(0);
  });

  it('leaves the repository of another project alone', () => {
    expect(run(other, ['fetch', 'origin']).status).toBe(0);
    expect(run(other, ['ls-remote', 'origin']).status).toBe(0);
    expect(run(other, ['push', 'origin', 'HEAD:refs/heads/x']).status).toBe(0);
  });

  it('puts its entry in front of an inherited guard, once, and a terminal pane keeps it', () => {
    const inherited = bare();
    Object.assign(inherited, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Kept' });
    applyGitRepoExecGuard(inherited);
    installStaysLocalBlock(inherited);
    const once = { ...inherited };
    installStaysLocalBlock(inherited);
    applyGitRepoExecGuard(inherited);
    expect(inherited).toEqual(once);
    expect(run(local, ['config', 'user.name'], inherited).stdout.trim()).toBe('Kept');
    expect(run(local, ['config', 'core.hooksPath'], inherited).stdout.trim()).toBe('/dev/null');
    for (const args of REMOTE_COMMANDS) expect(run(local, args, inherited).status).not.toBe(0);

    const pane = withoutGitRepoExecGuard({ ...inherited });
    expect(pane).toMatchObject({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_VALUE_1: staysLocalGitConfig() });
    expect(run(local, ['push', 'origin', 'HEAD:refs/heads/x'], pane).status).not.toBe(0);
    expect(bin.calls('git-remote-marker')).toEqual([]);
  });

  it('refuses a fetch in a private tree', async () => {
    const head = git(local, 'rev-parse', 'HEAD');
    await expect(withPrivateWorktree({ dir: local }, head, (tree) => tree.fetch('main'))).rejects.toThrow('push_policy is never');
    expect(bin.calls('git-remote-marker')).toEqual([]);
  });
});

describe('the workspace of a stays-local issue (never-policy.ac4)', () => {
  // process.env has no block here: only the code keeps it from the remote.
  it('cuts the branch from the local target without a fetch', async () => {
    const head = commitFile(local, 'local.txt', 'only here\n');
    const made = await createWorktree(local, join(local, 'workspaces', 'feature-loc-1'), 'feature/loc-1', 'main');
    expect(made).toMatchObject({ success: true });
    expect(git(join(local, 'workspaces', 'feature-loc-1'), 'rev-parse', 'HEAD')).toBe(head);
    expect(bin.calls('git-remote-marker')).toEqual([]);
  });

  it('refuses a polyrepo project and an issue that spans projects before anything exists', async () => {
    const polyrepo = await createWorkspace({ projectConfig: { name: 'poly', path: join(root, 'poly') }, featureName: 'poly-1' });
    expect(polyrepo).toMatchObject({ success: false, workspacePath: '', errors: ['Project poly has several repositories, and push_policy: never works with one repository only.'] });
    const spanning = await createWorkspace({ projectConfig: { name: 'other', path: other }, featureName: 'oth-1', memberProjects: ['local'] });
    expect(spanning).toMatchObject({ success: false, workspacePath: '' });
    expect(spanning.errors[0]).toContain('OTH-1 spans several projects, and project local has push_policy: never.');
  });
});
