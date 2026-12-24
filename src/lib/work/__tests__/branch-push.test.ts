/**
 * PAN-6131: `pan task push` pushes each repository's issue branch from the host. Real git against
 * bare fixture remotes (no child_process mock): two repositories (the polyrepo case), the refusals
 * (target branch, detached HEAD, another issue's branch, a directory that is not a worktree of the
 * registered checkout), and a decoy `.git` file that must not redirect the push.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { branchPushRefusal, pushIssueBranches, trustedGitDir, type BranchPushRepo } from '../branch-push.js';

const GIT_ENV_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const;
const savedEnv: Record<string, string | undefined> = {};
let root: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=n', ...args], { cwd, encoding: 'utf8' }).trim();
}

/** A registered checkout with `origin` = a bare remote, and a linked worktree on `branch`. */
function fixtureRepo(name: string, branch: string): BranchPushRepo & { remote: string } {
  const remote = join(root, `${name}-remote.git`);
  const source = join(root, `${name}-source`);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  mkdirSync(source);
  git(source, 'init', '-q', '-b', 'main');
  writeFileSync(join(source, 'README.md'), 'seed\n');
  git(source, 'add', '-A');
  git(source, 'commit', '-q', '-m', 'seed');
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '-q', 'origin', 'main');
  const dir = join(root, 'workspace', name);
  mkdirSync(join(root, 'workspace'), { recursive: true });
  git(source, 'worktree', 'add', '-q', '-b', branch, dir);
  writeFileSync(join(dir, 'work.txt'), `${name}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'work', '-m', 'Item: item-1');
  return { repoKey: name, dir, sourceRepoPath: source, sourceBranch: branch, targetBranch: 'main', remote };
}

function remoteHead(remote: string, branch: string): string | null {
  try {
    return execFileSync('git', ['--git-dir', remote, 'rev-parse', `refs/heads/${branch}`], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

beforeEach(() => {
  for (const key of GIT_ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6131-push-')));
});

afterEach(() => {
  for (const key of GIT_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('pushIssueBranches (PAN-6131)', () => {
  it('pushes the issue branch of every repository and updates origin/<branch>, never the config', async () => {
    const api = fixtureRepo('api', 'feature/pan-1');
    const fe = fixtureRepo('fe', 'feature/pan-1');

    const outcomes = await pushIssueBranches('PAN-1', [api, fe]);

    expect(outcomes.map((outcome) => [outcome.repoKey, outcome.branch, outcome.ok])).toEqual([
      ['api', 'feature/pan-1', true],
      ['fe', 'feature/pan-1', true],
    ]);
    for (const repo of [api, fe]) {
      expect(remoteHead(repo.remote, 'feature/pan-1')).toBe(git(repo.dir, 'rev-parse', 'HEAD'));
      expect(git(repo.dir, 'rev-parse', 'refs/remotes/origin/feature/pan-1')).toBe(git(repo.dir, 'rev-parse', 'HEAD'));
      // No --set-upstream: a host config write would detach the sandbox's read-only mount of it.
      expect(() => git(repo.dir, 'config', '--get', 'branch.feature/pan-1.remote')).toThrow();
    }
  });

  it('pushes a strike branch, and refuses the target branch, a detached HEAD and another issue', async () => {
    const strike = fixtureRepo('strike', 'strike/pan-1');
    const onMain = fixtureRepo('onmain', 'feature/pan-1');
    git(onMain.dir, 'checkout', '-q', '--detach');
    // The configured source branch is still feature/pan-1; HEAD sits on another issue's branch.
    const other = { ...fixtureRepo('other', 'feature/pan-12'), sourceBranch: 'feature/pan-1' };

    const outcomes = await pushIssueBranches('PAN-1', [strike, onMain, other]);

    expect(outcomes[0]).toMatchObject({ branch: 'strike/pan-1', ok: true });
    expect(outcomes[1]).toMatchObject({ branch: null, ok: false });
    expect(outcomes[1]!.message).toMatch(/detached/);
    expect(outcomes[2]).toMatchObject({ branch: 'feature/pan-12', ok: false });
    expect(remoteHead(other.remote, 'feature/pan-12')).toBeNull();
  });

  it('never pushes main, even when HEAD is on it', async () => {
    const repo = fixtureRepo('m', 'feature/pan-1');
    const source = repo.sourceRepoPath;
    const before = remoteHead(repo.remote, 'main');
    git(source, 'commit', '-q', '--allow-empty', '-m', 'local only');

    const [outcome] = await pushIssueBranches('PAN-1', [{ ...repo, dir: source }]);

    expect(outcome).toMatchObject({ branch: 'main', ok: false });
    expect(remoteHead(repo.remote, 'main')).toBe(before);
  });

  it('ignores a decoy .git file the agent wrote and pushes through the registered worktree entry', async () => {
    const repo = fixtureRepo('victim', 'feature/pan-1');
    const decoyRemote = join(root, 'attacker-remote.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', decoyRemote]);
    const fake = join(repo.dir, 'fake-git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'feature/pan-1', fake]);
    git(fake, 'remote', 'add', 'origin', decoyRemote);
    writeFileSync(join(repo.dir, '.git'), `gitdir: ${fake}\n`);

    const [outcome] = await pushIssueBranches('PAN-1', [repo]);

    expect(outcome).toMatchObject({ branch: 'feature/pan-1', ok: true });
    expect(remoteHead(repo.remote, 'feature/pan-1')).not.toBeNull();
    expect(remoteHead(decoyRemote, 'feature/pan-1')).toBeNull();
  });

  it('holds bookkeeping commits until a code commit goes with them (PAN-6114)', async () => {
    const repo = fixtureRepo('api', 'feature/pan-1');
    const commit = (folder: string, name: string) => {
      mkdirSync(join(repo.dir, folder), { recursive: true });
      writeFileSync(join(repo.dir, folder, name), name);
      git(repo.dir, 'add', '-A');
      git(repo.dir, 'commit', '-q', '-m', name);
    };
    // The first push of a branch is never held.
    commit('.pan/continues', 'first.json');
    expect((await pushIssueBranches('PAN-1', [repo]))[0]).not.toHaveProperty('held');
    const pushed = remoteHead(repo.remote, 'feature/pan-1');
    expect(pushed).toBe(git(repo.dir, 'rev-parse', 'HEAD'));

    commit('.pan/continues', 'second.json');
    expect((await pushIssueBranches('PAN-1', [repo]))[0]).toMatchObject({ ok: true, held: true });
    expect(remoteHead(repo.remote, 'feature/pan-1')).toBe(pushed);

    commit('src', 'next.ts');
    expect((await pushIssueBranches('PAN-1', [repo]))[0]).not.toHaveProperty('held');
    expect(remoteHead(repo.remote, 'feature/pan-1')).toBe(git(repo.dir, 'rev-parse', 'HEAD'));
  });

  it('refuses a directory that is not a worktree of the registered checkout', async () => {
    const repo = fixtureRepo('a', 'feature/pan-1');
    const stranger = fixtureRepo('b', 'feature/pan-1');

    await expect(trustedGitDir(stranger.dir, repo.sourceRepoPath)).rejects.toThrow(/not a worktree/);
    const [outcome] = await pushIssueBranches('PAN-1', [{ ...stranger, sourceRepoPath: repo.sourceRepoPath }]);
    expect(outcome).toMatchObject({ ok: false });
    expect(remoteHead(stranger.remote, 'feature/pan-1')).toBeNull();
  });
});

describe('branchPushRefusal (PAN-6131)', () => {
  const repo = { sourceBranch: 'feature/pan-61', targetBranch: 'develop' };

  it.each([
    ['feature/pan-61', null],
    ['feature/pan-61-slot-2', null],
    ['strike/pan-61', null],
    ['feature/pan-6131', 'not PAN-61'],
    ['develop', 'target branch'],
    ['main', 'target branch'],
    ['master', 'target branch'],
  ])('%s', (branch, expected) => {
    const refusal = branchPushRefusal(branch, 'PAN-61', repo);
    if (expected === null) expect(refusal).toBeNull();
    else expect(refusal).toContain(expected);
  });
});
