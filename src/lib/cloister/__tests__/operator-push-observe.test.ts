/**
 * PAN-7128 WI-13: settleOperatorPush observes the operator's push and aligns
 * the workspace with it. Real temp git repos, bare remotes and a second clone
 * that plays the operator.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TrustedWorkspaceRepoRoot } from '../../git/trusted-git-env.js';
import { settleOperatorPush } from '../operator-push-observe.js';
import { appendPipelineEntry, readPipelineJournal } from '../pipeline-journal.js';
import type { OperatorPushRepo } from '../operator-push-wait.js';

const ISSUE = 'PAN-1';
const BRANCH = 'feature/pan-1';
let root: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function commitFile(dir: string, file: string, message: string): string {
  writeFileSync(join(dir, file), `${message}\n`);
  git(dir, 'add', file);
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

/** A repository with a bare origin; `dir` is checked out on the issue branch. */
function repo(name: string): { dir: string; origin: string } {
  const origin = join(root, `${name}.git`);
  const dir = join(root, 'workspace', name);
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'remote', 'add', 'origin', origin);
  commitFile(dir, 'README.md', 'init');
  git(dir, 'push', '-q', 'origin', 'main');
  git(dir, 'switch', '-q', '-c', BRANCH);
  return { dir, origin };
}

function rootOf(repoKey: string, dir: string): TrustedWorkspaceRepoRoot {
  return { repoKey, dir, sourceBranch: BRANCH, targetBranch: 'main', isPolyrepo: false, layout: 'single', gitEnv: { ...process.env } };
}

function requestPush(workspace: string, repos: Array<{ repoKey: string; dir: string }>): void {
  const data: OperatorPushRepo[] = repos.map(({ repoKey, dir }) => ({
    repoKey, dir, branch: BRANCH, targetBranch: 'main', head: git(dir, 'rev-parse', 'HEAD'), remoteTip: null, commitCount: 2, commits: [], planFiles: [],
  }));
  appendPipelineEntry(workspace, { type: 'operator.push-requested', issueId: ISSUE, data: { repos: data } });
}

/** The operator squashes the branch in their own clone and pushes it. */
function operatorPushesSquash(origin: string, name: string): string {
  const clone = join(root, `operator-${name}`);
  git(root, 'clone', '-q', origin, clone);
  git(clone, 'switch', '-q', '-c', BRANCH);
  writeFileSync(join(clone, 'a.txt'), 'item a\n');
  writeFileSync(join(clone, 'b.txt'), 'item b\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'feat: the whole change');
  git(clone, 'push', '-q', 'origin', `HEAD:${BRANCH}`);
  return git(clone, 'rev-parse', 'HEAD');
}

const observedEntries = (workspace: string) => readPipelineJournal(workspace).filter((entry) => entry.type === 'operator.push-observed');

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'operator-push-observe-')));
  writeFileSync(join(root, 'empty-gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']) vi.stubEnv(key, 'Overdeck Test');
  for (const key of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']) vi.stubEnv(key, 'test@overdeck.local');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('settleOperatorPush (PAN-7128)', () => {
  it('resets to the squashed push and keeps the item commits under refs/overdeck/local (ac1)', async () => {
    const { dir, origin } = repo('app');
    commitFile(dir, 'a.txt', 'item a');
    const oldHead = commitFile(dir, 'b.txt', 'item b');
    requestPush(dir, [{ repoKey: 'app', dir }]);
    const pushed = operatorPushesSquash(origin, 'app');

    await expect(settleOperatorPush(ISSUE, dir, { roots: async () => [rootOf('app', dir)] })).resolves.toEqual({ kind: 'settled' });
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(pushed);
    expect(git(dir, 'rev-parse', `refs/overdeck/local/pan-1/${oldHead}`)).toBe(oldHead);
    expect(observedEntries(dir).map((entry) => entry.data?.repos)).toEqual([[{ repoKey: 'app', remoteTip: pushed, aligned: true }]]);
  });

  it('moves nothing and asks for a merge when the agent committed after pan done (ac2)', async () => {
    const { dir, origin } = repo('app');
    commitFile(dir, 'a.txt', 'item a');
    requestPush(dir, [{ repoKey: 'app', dir }]);
    const newer = commitFile(dir, 'c.txt', 'review fix');
    operatorPushesSquash(origin, 'app');

    const result = await settleOperatorPush(ISSUE, dir, { roots: async () => [rootOf('app', dir)] });
    expect(result).toEqual({
      kind: 'waiting',
      message: `Your push replaced commits the workspace has built on. Merge origin/${BRANCH} into the workspace, then run pan done ${ISSUE} again.`,
    });
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(newer);
  });

  it('answers waiting with the git error and journals nothing when origin cannot be read (ac3)', async () => {
    const { dir } = repo('app');
    commitFile(dir, 'a.txt', 'item a');
    requestPush(dir, [{ repoKey: 'app', dir }]);
    git(dir, 'remote', 'set-url', 'origin', join(root, 'no-such-remote.git'));

    const result = await settleOperatorPush(ISSUE, dir, { roots: async () => [rootOf('app', dir)] });
    expect(result.kind).toBe('waiting');
    expect(result.kind === 'waiting' && result.message).toContain(`could not read origin's ${BRANCH}`);
    expect(observedEntries(dir)).toEqual([]);
  });

  it('records only the pushed repository and keeps waiting for the other (ac4)', async () => {
    const fe = repo('fe');
    const api = repo('api');
    commitFile(fe.dir, 'a.txt', 'item a');
    commitFile(api.dir, 'a.txt', 'item a');
    const workspace = join(root, 'workspace');
    requestPush(workspace, [{ repoKey: 'fe', dir: fe.dir }, { repoKey: 'api', dir: api.dir }]);
    const pushed = operatorPushesSquash(fe.origin, 'fe');

    const result = await settleOperatorPush(ISSUE, workspace, { roots: async () => [rootOf('fe', fe.dir), rootOf('api', api.dir)] });
    expect(result).toEqual({ kind: 'waiting', message: `Waiting for your push of ${BRANCH} in ${api.dir}.` });
    expect(observedEntries(workspace).map((entry) => entry.data?.repos)).toEqual([[{ repoKey: 'fe', remoteTip: pushed, aligned: true }]]);
  });

  it('without a wait, answers waiting for a branch origin lacks and settled for a pushed one', async () => {
    const { dir } = repo('app');
    commitFile(dir, 'a.txt', 'item a');
    const roots = async () => [rootOf('app', dir)];
    expect(await settleOperatorPush(ISSUE, dir, { roots }))
      .toEqual({ kind: 'waiting', message: `The branch has commits the operator has not pushed; run \`pan done ${ISSUE}\`.` });
    git(dir, 'push', '-q', 'origin', BRANCH);
    expect(await settleOperatorPush(ISSUE, dir, { roots })).toEqual({ kind: 'settled' });
  });

  it('reviews a polyrepo issue whose second repository was never touched, on every settle (review finding 1)', async () => {
    const fe = repo('fe');
    const api = repo('api');
    commitFile(fe.dir, 'a.txt', 'item a');
    const workspace = join(root, 'workspace');
    requestPush(workspace, [{ repoKey: 'fe', dir: fe.dir }]);
    operatorPushesSquash(fe.origin, 'fe');
    const roots = async () => [rootOf('fe', fe.dir), rootOf('api', api.dir)];

    expect(await settleOperatorPush(ISSUE, workspace, { roots })).toEqual({ kind: 'settled' });
    // The wait is now pull-request; the review door settles again and must not wait on api.
    expect(await settleOperatorPush(ISSUE, workspace, { roots })).toEqual({ kind: 'settled' });
  });

  it('never resets over an uncommitted project-memory edit, and aligns once the tree is clean (review finding 2)', async () => {
    const { dir, origin } = repo('app');
    commitFile(dir, 'a.txt', 'item a');
    mkdirSync(join(dir, '.overdeck', 'memory'), { recursive: true });
    commitFile(dir, '.overdeck/memory/f.md', 'v1');
    requestPush(dir, [{ repoKey: 'app', dir }]);
    const head = git(dir, 'rev-parse', 'HEAD');
    const pushed = operatorPushesSquash(origin, 'app');
    writeFileSync(join(dir, '.overdeck', 'memory', 'f.md'), 'v2\n');
    const roots = async () => [rootOf('app', dir)];

    const first = await settleOperatorPush(ISSUE, dir, { roots });
    expect(first.kind).toBe('waiting');
    expect(first.kind === 'waiting' && first.message).toContain('has uncommitted changes to tracked files');
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(join(dir, '.overdeck', 'memory', 'f.md'), 'utf-8')).toBe('v2\n');
    // Nothing was aligned, so the push is not recorded yet and the next settle tries again.
    expect(observedEntries(dir)).toEqual([]);

    git(dir, 'restore', '.overdeck/memory/f.md');
    await expect(settleOperatorPush(ISSUE, dir, { roots })).resolves.toEqual({ kind: 'settled' });
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(pushed);
    expect(observedEntries(dir).map((entry) => entry.data?.repos)).toEqual([[{ repoKey: 'app', remoteTip: pushed, aligned: true }]]);
  });

  it.each(['dev/tool.sh', '.devcontainer/devcontainer.json'])('never resets over an uncommitted edit to a tracked %s (review cycle 3)', async (file) => {
    const { dir, origin } = repo('app');
    commitFile(dir, 'a.txt', 'item a');
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    commitFile(dir, file, 'v1');
    requestPush(dir, [{ repoKey: 'app', dir }]);
    const head = git(dir, 'rev-parse', 'HEAD');
    operatorPushesSquash(origin, 'app');
    writeFileSync(join(dir, file), 'v2\n');

    expect((await settleOperatorPush(ISSUE, dir, { roots: async () => [rootOf('app', dir)] })).kind).toBe('waiting');
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(join(dir, file), 'utf-8')).toBe('v2\n');
    expect(observedEntries(dir)).toEqual([]);
  });

  it('still aligns when only Overdeck runtime files under .pan/ are modified', async () => {
    const { dir, origin } = repo('app');
    commitFile(dir, 'a.txt', 'item a');
    mkdirSync(join(dir, '.pan', 'continues'), { recursive: true });
    commitFile(dir, '.pan/continues/PAN-1.xbrief.json', '{}');
    requestPush(dir, [{ repoKey: 'app', dir }]);
    const pushed = operatorPushesSquash(origin, 'app');
    writeFileSync(join(dir, '.pan', 'continues', 'PAN-1.xbrief.json'), '{"items":{}}\n');

    await expect(settleOperatorPush(ISSUE, dir, { roots: async () => [rootOf('app', dir)] })).resolves.toEqual({ kind: 'settled' });
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(pushed);
  });

  it('counts a committed project-memory change as work when there is no wait', async () => {
    const { dir } = repo('app');
    mkdirSync(join(dir, '.overdeck', 'memory'), { recursive: true });
    commitFile(dir, '.overdeck/memory/f.md', 'v1');
    expect(await settleOperatorPush(ISSUE, dir, { roots: async () => [rootOf('app', dir)] }))
      .toEqual({ kind: 'waiting', message: `The branch has commits the operator has not pushed; run \`pan done ${ISSUE}\`.` });
  });
});
