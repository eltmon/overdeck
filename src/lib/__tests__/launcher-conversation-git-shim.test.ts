/**
 * PAN-5281: conversations get a trailer-only `git` shim beside their `gh`
 * shim. It adds `Overdeck-Conversation: <id>` to `git commit` and refuses
 * nothing — conversations are operator sessions, so rebase, stash and
 * reset --hard pass straight through. An agent launched from inside a
 * conversation drops the conversation's guard dir and writes only its own
 * `Overdeck-Agent` trailer.
 *
 * Every git call runs with an environment isolated from the session running
 * the tests (NFR-3): `*\/git-guard` PATH segments are dropped, the
 * agent/conversation ids are deleted, and author/committer identities are fixed.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildConversationShimLines, buildGitGuardLines } from '../launcher-git-guard.js';

const CONVERSATION_ID = 'conv-5281-test';
const OPTOUT_CONVERSATION_ID = 'conv-6715-optout';
const ALL_CONVERSATION_ID = 'conv-6715-all';

const baseEnv: NodeJS.ProcessEnv = (() => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':'),
    GIT_AUTHOR_NAME: 'trailer', GIT_AUTHOR_EMAIL: 'trailer@example.test',
    GIT_COMMITTER_NAME: 'trailer', GIT_COMMITTER_EMAIL: 'trailer@example.test',
    // A global commit.gpgSign=true would make every fixture commit fail without a key.
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
  };
  delete env.OVERDECK_AGENT_ID;
  delete env.OVERDECK_CONVERSATION;
  return env;
})();
const realEnv: NodeJS.ProcessEnv = { ...baseEnv, OVERDECK_PAN_GIT_OP: '1' };
const shimEnv: NodeJS.ProcessEnv = { ...baseEnv, OVERDECK_PAN_GIT_OP: '' };

let home: string;
let shim: string;
let optoutShim: string;
let allShim: string;
let optedRepo: string;
let otherRepo: string;
let previousHome: string | undefined;
let repoCounter = 0;

interface RunResult {
  status: number;
  stderr: string;
}

function run(args: string[], cwd: string, env: NodeJS.ProcessEnv = shimEnv): RunResult {
  return runShim(shim, args, cwd, env);
}

function runShim(shimPath: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = shimEnv): RunResult {
  const result = spawnSync(shimPath, args, { cwd, encoding: 'utf8', env });
  return { status: result.status ?? 1, stderr: result.stderr ?? '' };
}

function realGit(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, env: realEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function newRepo(): string {
  const dir = join(home, `fixture-${++repoCounter}`);
  execFileSync('git', ['init', '--quiet', '-b', 'main', dir], { env: realEnv, stdio: 'ignore' });
  return dir;
}

function newRepoWithCommit(name: string): string {
  const dir = join(home, name);
  execFileSync('git', ['init', '--quiet', '-b', 'main', dir], { env: realEnv, stdio: 'ignore' });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'initial'], { cwd: dir, env: realEnv, stdio: 'ignore' });
  return dir;
}

function trailerValues(key: string, cwd: string): string[] {
  const out = realGit(['log', '-1', `--format=%(trailers:key=${key},valueonly)`], cwd);
  return out === '' ? [] : out.split('\n');
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'conversation-git-shim-'));
  previousHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;
  execFileSync('bash', ['-ec', buildConversationShimLines(CONVERSATION_ID, false).join('\n')], {
    cwd: home,
    env: realEnv,
    stdio: 'ignore',
  });
  shim = join(home, 'conversations', CONVERSATION_ID, 'git-guard', 'git');

  // PAN-6715: opted-out and 'all' shims, plus the real-git fixtures their tests commit against.
  optedRepo = newRepoWithCommit('opted-repo');
  otherRepo = newRepoWithCommit('other-repo');
  execFileSync(
    'bash',
    ['-ec', buildConversationShimLines(OPTOUT_CONVERSATION_ID, false, [optedRepo]).join('\n')],
    { cwd: home, env: realEnv, stdio: 'ignore' },
  );
  optoutShim = join(home, 'conversations', OPTOUT_CONVERSATION_ID, 'git-guard', 'git');
  execFileSync(
    'bash',
    ['-ec', buildConversationShimLines(ALL_CONVERSATION_ID, false, 'all').join('\n')],
    { cwd: home, env: realEnv, stdio: 'ignore' },
  );
  allShim = join(home, 'conversations', ALL_CONVERSATION_ID, 'git-guard', 'git');
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe('conversation git shim (PAN-5281)', () => {
  it('adds an Overdeck-Conversation trailer to git commit', () => {
    const fixture = newRepo();
    const result = run(['commit', '--allow-empty', '-m', 'x'], fixture);
    expect(result.status).toBe(0);
    expect(trailerValues('Overdeck-Conversation', fixture)).toEqual([CONVERSATION_ID]);
  });

  it('adds the trailer when the repository sets trailer.ifmissing=doNothing', () => {
    const fixture = newRepo();
    realGit(['config', 'trailer.ifmissing', 'doNothing'], fixture);
    const result = run(['commit', '--allow-empty', '-m', 'x'], fixture);
    expect(result.status).toBe(0);
    expect(trailerValues('Overdeck-Conversation', fixture)).toEqual([CONVERSATION_ID]);
  });

  it('allows git rebase, git stash and git reset --hard', () => {
    const fixture = newRepo();
    writeFileSync(join(fixture, 'a.txt'), 'a\n');
    realGit(['add', 'a.txt'], fixture);
    realGit(['commit', '-m', 'base'], fixture);
    realGit(['branch', 'side'], fixture);
    writeFileSync(join(fixture, 'main.txt'), 'main\n');
    realGit(['add', 'main.txt'], fixture);
    realGit(['commit', '-m', 'on main'], fixture);
    realGit(['checkout', '--quiet', 'side'], fixture);
    writeFileSync(join(fixture, 'side.txt'), 'side\n');
    realGit(['add', 'side.txt'], fixture);
    realGit(['commit', '-m', 'on side'], fixture);

    writeFileSync(join(fixture, 'a.txt'), 'changed\n');
    const stash = run(['stash', 'push'], fixture);
    expect(stash.stderr).not.toContain('Overdeck');
    expect(stash.status).toBe(0);

    writeFileSync(join(fixture, 'a.txt'), 'changed again\n');
    const reset = run(['reset', '--hard', 'HEAD'], fixture);
    expect(reset.stderr).not.toContain('Overdeck');
    expect(reset.status).toBe(0);

    const rebase = run(['rebase', 'main'], fixture);
    expect(rebase.stderr).not.toContain('Overdeck');
    expect(rebase.status).toBe(0);
    expect(realGit(['log', '-1', '--format=%s', 'HEAD~1'], fixture)).toBe('on main');
  });

  it('adds no trailer with OVERDECK_PAN_GIT_OP=1', () => {
    const fixture = newRepo();
    const result = run(['commit', '--allow-empty', '-m', 'x'], fixture, realEnv);
    expect(result.status).toBe(0);
    expect(trailerValues('Overdeck-Conversation', fixture)).toEqual([]);
  });

  it('an agent inside a conversation writes only Overdeck-Agent', () => {
    const fixture = newRepo();
    const script = [
      ...buildConversationShimLines('conv-outer-5281', false),
      ...buildGitGuardLines('agent-in-conv', fixture),
      'export OVERDECK_PAN_GIT_OP=',
      `git -C '${fixture}' commit --allow-empty -m x`,
    ].join('\n');
    execFileSync('bash', ['-ec', script], { cwd: home, env: realEnv, stdio: 'ignore' });
    expect(trailerValues('Overdeck-Agent', fixture)).toEqual(['agent-in-conv']);
    expect(trailerValues('Overdeck-Conversation', fixture)).toEqual([]);
  });
});

describe('commit trailer opt-out (PAN-6715)', () => {
  it('adds no trailer to a commit in an opted-out repository (PAN-6715)', () => {
    const result = runShim(optoutShim, ['commit', '--allow-empty', '-m', 'x'], optedRepo);
    expect(result.status).toBe(0);
    expect(trailerValues('Overdeck-Conversation', optedRepo)).toEqual([]);
  });

  it('still adds the trailer in a repository that is not opted out (PAN-6715)', () => {
    const result = runShim(optoutShim, ['commit', '--allow-empty', '-m', 'x'], otherRepo);
    expect(result.status).toBe(0);
    expect(trailerValues('Overdeck-Conversation', otherRepo)).toEqual([OPTOUT_CONVERSATION_ID]);
  });

  it('follows git -C to the target repository in both directions (PAN-6715)', () => {
    const toOpted = runShim(optoutShim, ['-C', optedRepo, 'commit', '--allow-empty', '-m', 'x'], otherRepo);
    expect(toOpted.status).toBe(0);
    expect(trailerValues('Overdeck-Conversation', optedRepo)).toEqual([]);

    const toOther = runShim(optoutShim, ['-C', otherRepo, 'commit', '--allow-empty', '-m', 'x'], optedRepo);
    expect(toOther.status).toBe(0);
    expect(trailerValues('Overdeck-Conversation', otherRepo)).toEqual([OPTOUT_CONVERSATION_ID]);
  });

  it('covers a linked worktree and a subdirectory of an opted-out repository (PAN-6715)', () => {
    const worktree = join(home, 'opted-wt');
    execFileSync('git', ['worktree', 'add', '-b', 'wt', worktree], { cwd: optedRepo, env: realEnv, stdio: 'ignore' });
    const wtResult = runShim(optoutShim, ['commit', '--allow-empty', '-m', 'x'], worktree);
    expect(wtResult.status).toBe(0);
    expect(trailerValues('Overdeck-Conversation', worktree)).toEqual([]);

    const sub = join(optedRepo, 'sub');
    mkdirSync(sub, { recursive: true });
    const subResult = runShim(optoutShim, ['commit', '--allow-empty', '-m', 'x'], sub);
    expect(subResult.status).toBe(0);
    expect(trailerValues('Overdeck-Conversation', optedRepo)).toEqual([]);
  });

  it('adds no trailer on --amend in an opted-out repository (PAN-6715)', () => {
    const result = runShim(optoutShim, ['commit', '--amend', '--allow-empty', '-m', 'amended'], optedRepo);
    expect(result.status).toBe(0);
    expect(trailerValues('Overdeck-Conversation', optedRepo)).toEqual([]);
  });

  it('adds no trailer anywhere when the opt-out is all (PAN-6715)', () => {
    const fixture = newRepo();
    const result = runShim(allShim, ['commit', '--allow-empty', '-m', 'x'], fixture);
    expect(result.status).toBe(0);
    expect(trailerValues('Overdeck-Conversation', fixture)).toEqual([]);
  });

  it('materializes when an opt-out path is missing or not a repository (PAN-6715)', () => {
    const plainDir = join(home, 'plain-dir');
    mkdirSync(plainDir, { recursive: true });
    const missingId = 'conv-6715-missing';
    execFileSync(
      'bash',
      ['-ec', buildConversationShimLines(missingId, false, [join(home, 'missing'), plainDir]).join('\n')],
      { cwd: home, env: realEnv, stdio: 'ignore' },
    );
    const missingShim = join(home, 'conversations', missingId, 'git-guard', 'git');
    const fixture = newRepo();
    const result = runShim(missingShim, ['commit', '--allow-empty', '-m', 'x'], fixture);
    expect(result.status).toBe(0);
    expect(trailerValues('Overdeck-Conversation', fixture)).toEqual([missingId]);
  });
});
