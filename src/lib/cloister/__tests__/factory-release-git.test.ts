import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { changesBetween, fetchBaseBranch, isAncestor, parseChangeSubject, type GitRunner } from '../factory-release-git.js';

const execFileAsync = promisify(execFile);

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  HOME: tmpdir(),
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, env: GIT_ENV });
  return stdout.trim();
}

async function commit(cwd: string, subject: string): Promise<string> {
  await git(cwd, 'commit', '--allow-empty', '--no-verify', '-q', '-m', subject);
  return git(cwd, 'rev-parse', 'HEAD');
}

let root: string;
let repo: string;
let first: string;
let second: string;
let third: string;
let side: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'release-git-'));
  repo = join(root, 'repo');
  await execFileAsync('git', ['init', '-q', '-b', 'main', repo], { env: GIT_ENV });
  first = await commit(repo, 'ABC-1: one (#10)');
  second = await commit(repo, 'ABC-2: two (#11)');
  third = await commit(repo, 'chore: three');
  await git(repo, 'branch', 'side', first);
  await git(repo, 'switch', '-q', 'side');
  side = await commit(repo, 'side work');
  await git(repo, 'switch', '-q', 'main');
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('isAncestor', () => {
  it('returns true, false and null', async () => {
    expect(await isAncestor(repo, first, third)).toBe(true);
    expect(await isAncestor(repo, side, third)).toBe(false);
    expect(await isAncestor(repo, 'f'.repeat(40), third)).toBeNull();
  });

  it('refuses an argument that looks like an option without running git', async () => {
    const runner = vi.fn<GitRunner>();
    expect(await isAncestor(repo, '--upload-pack=x', third, runner)).toBeNull();
    expect(runner).not.toHaveBeenCalled();
  });
});

describe('changesBetween', () => {
  it('lists the first-parent commits after the previous deployment, newest first', async () => {
    const result = await changesBetween(repo, first, third);
    expect(result).toEqual({
      truncated: false,
      changes: [
        { sha: third, subject: 'chore: three', issueId: null, pr: null },
        { sha: second, subject: 'ABC-2: two (#11)', issueId: 'ABC-2', pr: 11 },
      ],
    });
  });

  it('lists only the deployed commit when there is no previous deployment', async () => {
    const result = await changesBetween(repo, null, second);
    expect(result).toEqual({ truncated: false, changes: [{ sha: second, subject: 'ABC-2: two (#11)', issueId: 'ABC-2', pr: 11 }] });
  });

  it('keeps 50 changes and sets truncated when there were 51', async () => {
    const many = join(root, 'many');
    await execFileAsync('git', ['init', '-q', '-b', 'main', many], { env: GIT_ENV });
    const base = await commit(many, 'base');
    let head = base;
    for (let i = 1; i <= 51; i += 1) head = await commit(many, `PAN-${i}: change ${i}`);
    const result = await changesBetween(many, base, head);
    expect(result.truncated).toBe(true);
    expect(result.changes).toHaveLength(50);
    expect(result.changes[0]).toMatchObject({ sha: head, issueId: 'PAN-51' });
  }, 30_000);

  it('throws when git fails', async () => {
    await expect(changesBetween(repo, null, 'f'.repeat(40))).rejects.toThrow(/git log failed/);
  });
});

describe('fetchBaseBranch', () => {
  it('returns false without an origin and true with one', async () => {
    expect(await fetchBaseBranch(repo, 'main')).toBe(false);
    const clone = join(root, 'clone');
    await execFileAsync('git', ['clone', '-q', repo, clone], { env: GIT_ENV });
    expect(await fetchBaseBranch(clone, 'main')).toBe(true);
    expect(await isAncestor(clone, third, 'origin/main')).toBe(true);
  });
});

describe('parseChangeSubject', () => {
  it('redacts and cuts the subject and parses the issue and PR', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const change = parseChangeSubject('a'.repeat(40), `XYZ-9 leak ${token} ${'y'.repeat(300)} (#77)`);
    expect(change.issueId).toBe('XYZ-9');
    expect(change.pr).toBe(77);
    expect(change.subject).not.toContain(token);
    expect(change.subject.length).toBeLessThanOrEqual(200);
    expect(parseChangeSubject('b'.repeat(40), 'fix things')).toMatchObject({ issueId: null, pr: null });
  });
});
