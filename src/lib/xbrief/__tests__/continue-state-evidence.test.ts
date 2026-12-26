/**
 * PAN-7128: markItemsDone records evidence for an operator-push issue's local
 * trailer commit and for commitless ids, refuses a HEAD off the issue branch,
 * keeps an already-closed id after a squash, and leaves ordinary closes
 * byte-for-byte unchanged. Real temp git repos; global git config isolated.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ItemNotVerifiable,
  continueStatePath,
  markItemsDone,
  readContinueState,
  setItemStatus,
} from '../continue-state.js';

const ISSUE = 'PAN-7128';
const BRANCH = 'feature/pan-7128';

let root: string;
let planHome: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function commitItem(itemId: string, file: string): string {
  writeFileSync(join(planHome, file), `${file}\n`, 'utf8');
  git(planHome, 'add', '-A');
  git(planHome, 'commit', '-q', '-m', `feat(cli): ${file}\n\nItem: ${itemId}`);
  return git(planHome, 'rev-parse', 'HEAD').trim();
}

const local = () => new Map([[planHome, BRANCH]]);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'continue-evidence-')));
  planHome = join(root, 'repo');
  mkdirSync(planHome, { recursive: true });
  writeFileSync(join(root, 'empty-gitconfig'), '');
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  git(root, 'init', '--bare', '-q', '-b', 'main', 'remote.git');
  git(planHome, 'init', '-q', '-b', 'main');
  git(planHome, 'config', 'user.email', 'test@overdeck.local');
  git(planHome, 'config', 'user.name', 'Overdeck Test');
  git(planHome, 'config', 'commit.gpgsign', 'false');
  git(planHome, 'remote', 'add', 'origin', join(root, 'remote.git'));
  writeFileSync(join(planHome, 'README.md'), 'seed\n', 'utf8');
  git(planHome, 'add', '-A');
  git(planHome, 'commit', '-q', '-m', 'chore: seed');
  git(planHome, 'push', '-q', 'origin', 'main');
  git(planHome, 'switch', '-q', '-c', BRANCH);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('markItemsDone evidence (PAN-7128)', () => {
  it('records a local, unpushed trailer commit as evidence with localBranchByRoot (ac1)', async () => {
    const sha = commitItem('a', 'a.txt');
    const result = await markItemsDone(planHome, ISSUE, ['a'], { requirePushed: true, localBranchByRoot: local() });
    expect(result.a).toMatchObject({ status: 'completed', evidence: { kind: 'commit', sha, repoRoot: planHome, pushed: false } });
    expect(readContinueState(planHome, ISSUE)?.items?.a?.evidence).toEqual({ kind: 'commit', sha, repoRoot: planHome, pushed: false });
  });

  it('throws a wrong-branch failure for a detached HEAD and writes nothing (ac2)', async () => {
    commitItem('a', 'a.txt');
    git(planHome, 'switch', '-q', '--detach');
    const error = await markItemsDone(planHome, ISSUE, ['a'], { requirePushed: true, localBranchByRoot: local() }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ItemNotVerifiable);
    expect((error as ItemNotVerifiable).failures.map((failure) => failure.kind)).toEqual(['wrong-branch']);
    expect(readContinueState(planHome, ISSUE)).toBeNull();
  });

  it('returns an id already closed with evidence unchanged after its commit is gone (ac3)', async () => {
    commitItem('a', 'a.txt');
    const first = await markItemsDone(planHome, ISSUE, ['a'], { requirePushed: true, localBranchByRoot: local() });
    // A squash on a new branch from main: the trailer commit is no longer reachable from HEAD.
    git(planHome, 'switch', '-q', '-C', BRANCH, 'main');
    const before = readFileSync(continueStatePath(planHome, ISSUE), 'utf-8');
    const again = await markItemsDone(planHome, ISSUE, ['a'], { requirePushed: true, localBranchByRoot: local() });
    expect(again.a).toEqual(first.a);
    expect(readFileSync(continueStatePath(planHome, ISSUE), 'utf-8')).toBe(before);
  });

  it('writes no evidence key for an ordinary close of a pushed trailer commit (ac4)', async () => {
    commitItem('a', 'a.txt');
    git(planHome, 'push', '-q', 'origin', BRANCH);
    await markItemsDone(planHome, ISSUE, ['a'], { requirePushed: true });
    const item = readContinueState(planHome, ISSUE)?.items?.a ?? {};
    expect(Object.keys(item).sort()).toEqual(['doneAt', 'status']);
  });

  it('rejects an unpushed trailer commit without the new options (ac5)', async () => {
    commitItem('a', 'a.txt');
    git(planHome, 'push', '-q', 'origin', `main:${BRANCH}`);
    const error = await markItemsDone(planHome, ISSUE, ['a'], { requirePushed: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ItemNotVerifiable);
    expect((error as ItemNotVerifiable).failures.map((failure) => failure.kind)).toEqual(['unpushed']);
  });

  it('closes commitless ids with their evidence and no git, alongside a commit id', async () => {
    commitItem('b', 'b.txt');
    git(planHome, 'push', '-q', 'origin', BRANCH);
    const commitless = new Map([
      ['study', { kind: 'file' as const, path: '/notes/study.md' }],
      ['study.ac1', { kind: 'result' as const, text: 'chose X' }],
    ]);
    const result = await markItemsDone(planHome, ISSUE, ['study', 'study.ac1', 'b'], { requirePushed: true, commitless });
    expect(result.study?.evidence).toEqual({ kind: 'file', path: '/notes/study.md' });
    expect(result['study.ac1']?.evidence).toEqual({ kind: 'result', text: 'chose X' });
    expect(result.b).not.toHaveProperty('evidence');
  });

  it('closes only commitless ids outside any git checkout', async () => {
    const outside = join(root, 'not-a-repo');
    mkdirSync(outside, { recursive: true });
    const commitless = new Map([['pick', { kind: 'result' as const, text: 'use A' }]]);
    const result = await markItemsDone(outside, ISSUE, ['pick'], { requirePushed: true, commitless });
    expect(result.pick).toMatchObject({ status: 'completed', evidence: { kind: 'result', text: 'use A' } });
  });

  it('drops evidence and doneAt when an item is reopened to pending', async () => {
    const commitless = new Map([['pick', { kind: 'result' as const, text: 'use A' }]]);
    await markItemsDone(planHome, ISSUE, ['pick'], { requirePushed: true, commitless });
    setItemStatus(planHome, ISSUE, 'pick', 'pending');
    expect(readContinueState(planHome, ISSUE)?.items?.pick).toEqual({ status: 'pending' });
  });
});
