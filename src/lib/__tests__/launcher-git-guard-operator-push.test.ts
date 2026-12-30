/**
 * PAN-7128 WI-18: the agent shims refuse `git push` and `gh pr create` in a
 * repository whose project sets `push_policy: operator`. Each case runs the
 * generated shim against real temp repositories with bare remotes (git) or a
 * fake real `gh` that echoes its arguments and exits 3.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const policy = vi.hoisted(() => ({ repos: [] as readonly string[] | 'all' }));
vi.mock('../projects/push-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/push-policy.js')>()),
  resolveOperatorPushRepos: () => policy.repos,
}));

import { buildGitGuardLines } from '../launcher-git-guard.js';

let home: string;
let previousHome: string | undefined;
let fakeBin: string;

const env = {
  ...process.env,
  OVERDECK_PAN_GIT_OP: '',
  OVERDECK_GH_METERED: '1',
  GIT_AUTHOR_NAME: 'guard', GIT_AUTHOR_EMAIL: 'guard@example.test',
  GIT_COMMITTER_NAME: 'guard', GIT_COMMITTER_EMAIL: 'guard@example.test',
};

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A registered checkout with a bare origin, and a linked worktree on feature/<issue>. */
function project(name: string, issue: string): { primary: string; workspace: string; origin: string } {
  const origin = join(home, `${name}-origin.git`);
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', origin], { stdio: 'ignore' });
  const primary = join(home, name);
  execFileSync('git', ['init', '--quiet', '-b', 'main', primary], { stdio: 'ignore' });
  git(['commit', '--quiet', '--allow-empty', '-m', 'init'], primary);
  git(['remote', 'add', 'origin', origin], primary);
  git(['push', '--quiet', 'origin', 'main'], primary);
  const workspace = join(primary, 'workspaces', `feature-${issue}`);
  git(['worktree', 'add', '--quiet', '-b', `feature/${issue}`, workspace, 'main'], primary);
  git(['commit', '--quiet', '--allow-empty', '-m', 'work'], workspace);
  return { primary, workspace, origin };
}

function install(agentId: string, root: string): { git: string; gh: string } {
  execFileSync('bash', ['-ec', buildGitGuardLines(agentId, root, 'default', 'work').join('\n')], {
    cwd: home,
    stdio: 'ignore',
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
  });
  const dir = join(home, 'agents', agentId, 'git-guard');
  return { git: join(dir, 'git'), gh: join(dir, 'gh') };
}

function run(shim: string, args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('sh', [shim, ...args], { cwd, encoding: 'utf8', env });
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

const branches = (origin: string) => execFileSync('git', ['--git-dir', origin, 'branch', '--list'], { encoding: 'utf8' });

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'git-guard-operator-push-')));
  previousHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;
  fakeBin = join(home, 'fake-bin');
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, 'gh'), '#!/bin/sh\necho "real-gh $*"\nexit 3\n');
  chmodSync(join(fakeBin, 'gh'), 0o755);
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe('agent shims for push_policy: operator (PAN-7128)', () => {
  it('refuses git push and gh pr create in a worktree of an operator repository (ac1)', () => {
    const op = project('op', 'op-1');
    policy.repos = [op.primary];
    const shims = install('agent-op-1', op.workspace);

    const push = run(shims.git, ['push', 'origin', 'feature/op-1'], op.workspace);
    expect(push.status).toBe(1);
    expect(push.stderr).toContain('Overdeck refused git push: push_policy does not let agents push this repository');
    expect(branches(op.origin)).not.toContain('feature/op-1');

    const pr = run(shims.gh, ['pr', 'create', '--fill'], op.workspace);
    expect(pr.status).toBe(1);
    expect(pr.stderr).toContain('Overdeck refused gh pr create: push_policy does not let agents push');
    expect(pr.stdout).not.toContain('real-gh');
  });

  it('passes a push of its own branch in an ordinary repository to git (ac2)', () => {
    const plain = project('plain', 'pl-1');
    const op = project('op2', 'op-2');
    policy.repos = [op.primary];
    const shims = install('agent-pl-1', plain.workspace);

    const push = run(shims.git, ['push', 'origin', 'feature/pl-1'], plain.workspace);
    expect(push.stderr).not.toContain('push_policy');
    expect(push.status).toBe(0);
    expect(branches(plain.origin)).toContain('feature/pl-1');
    expect(run(shims.gh, ['pr', 'create', '--fill'], plain.workspace).stdout).toContain('real-gh pr create --fill');
  });

  it('refuses a push from a polyrepo member worktree and through git -C (ac3)', () => {
    const wrapper = join(home, 'poly');
    mkdirSync(wrapper, { recursive: true });
    const member = project('poly-api', 'po-1');
    policy.repos = [wrapper, member.primary];
    const shims = install('agent-po-1', wrapper);

    expect(run(shims.git, ['push', 'origin', 'feature/po-1'], member.workspace).status).toBe(1);
    const viaC = run(shims.git, ['-C', member.workspace, 'push', 'origin', 'feature/po-1'], home);
    expect(viaC.status).toBe(1);
    expect(viaC.stderr).toContain('push_policy does not let agents push');
    expect(branches(member.origin)).not.toContain('feature/po-1');
  });

  it("refuses every repository's push when projects.yaml could not be read", () => {
    const any = project('any', 'an-1');
    policy.repos = 'all';
    const shims = install('agent-an-1', any.workspace);
    expect(run(shims.git, ['push', 'origin', 'feature/an-1'], any.workspace).status).toBe(1);
  });
});
