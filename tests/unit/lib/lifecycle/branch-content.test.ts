/** PAN-7453: real repositories, because the answer is git's. GitHub's `refs/pull/<n>/head` is written by hand. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { branchContentIsMerged } from '../../../../src/lib/lifecycle/branch-content.js';

let root: string;
let author: string;
let host: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }).trim();
const commit = (text: string, message: string, file = 'a.txt') => {
  writeFileSync(join(author, file), text);
  git(author, 'add', '.');
  git(author, 'commit', '-qm', message);
  return git(author, 'rev-parse', 'HEAD');
};
const LINES = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
const withLine = (at: number, text: string) => LINES.map((line, index) => (index === at ? text : line)).join('\n');

/** Pull request 7: two commits on feature/pan-1, merged as one, after which main changes the same line. */
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-7453-')));
  const origin = join(root, 'origin.git');
  author = join(root, 'author');
  host = join(root, 'host');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'init', '-q', '-b', 'main', author);
  git(author, 'config', 'user.email', 'a@b.c');
  git(author, 'config', 'user.name', 'a');
  git(author, 'remote', 'add', 'origin', origin);
  commit(LINES.join('\n'), 'base');
  git(author, 'push', '-q', 'origin', 'main');
  git(root, 'clone', '-q', origin, host);
  git(author, 'switch', '-q', '-c', 'feature/pan-1');
  commit(withLine(4, 'five'), 'part one');
  commit('new', 'part two', 'b.txt');
  git(author, 'push', '-q', 'origin', 'feature/pan-1', 'HEAD:refs/pull/7/head');
  git(author, 'switch', '-q', 'main');
  git(author, 'merge', '-q', '--squash', 'feature/pan-1');
  git(author, 'commit', '-qm', 'PAN-1 (#7)');
  commit(withLine(4, 'fünf'), 'later work on the same line');
  git(author, 'push', '-q', 'origin', 'main');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A second branch from main as it was before the merge; pushed. */
function leftover(...changes: Array<[text: string, file?: string]>): string {
  git(author, 'switch', '-q', '-c', 'pan-1-wip', 'main~2');
  let tip = '';
  for (const [text, file] of changes) tip = commit(text, 'WIP', file);
  git(author, 'push', '-q', 'origin', 'pan-1-wip');
  return tip;
}

describe('branchContentIsMerged', () => {
  it('finds content that was merged through another branch, although main changed the same line later', async () => {
    const tip = leftover(['new', 'b.txt'], [withLine(4, 'five')]);
    expect(git(author, 'cherry', 'main', tip)).toMatch(/^\+/m); // git itself calls it unmerged
    await expect(branchContentIsMerged(host, tip, [7])).resolves.toBe(true);
    await expect(branchContentIsMerged(host, tip, [3, 7])).resolves.toBe(true); // a number without a pull request
  });

  it('is no for a commit more than the pull request, and for a branch with another version of the line', async () => {
    const more = leftover([withLine(4, 'five')], ['more', 'c.txt']);
    await expect(branchContentIsMerged(host, more, [7])).resolves.toBe(false);
    const conflict = commit(withLine(4, 'V'), 'another version');
    git(author, 'push', '-q', 'origin', 'pan-1-wip');
    await expect(branchContentIsMerged(host, conflict, [7])).resolves.toBe(false);
  });

  it('is no for a change the pull request took back before its merge', async () => {
    git(author, 'switch', '-q', '-c', 'feature/pan-2', 'main');
    commit('try', 'try it', 'd.txt');
    git(author, 'push', '-q', 'origin', 'HEAD:refs/heads/pan-2-try');
    const tip = git(author, 'rev-parse', 'HEAD~0');
    git(author, 'switch', '-q', '-c', 'pan-2-again', 'main');
    commit('try', 'the same on its own', 'd.txt');
    const alone = git(author, 'rev-parse', 'HEAD');
    git(author, 'push', '-q', 'origin', 'pan-2-again');
    git(author, 'switch', '-q', 'feature/pan-2');
    git(author, 'rm', '-q', 'd.txt');
    commit('kept', 'without it', 'e.txt');
    git(author, 'push', '-q', 'origin', 'HEAD:refs/pull/8/head');
    await expect(branchContentIsMerged(host, alone, [8])).resolves.toBe(false);
    await expect(branchContentIsMerged(host, tip, [8])).resolves.toBe(true); // the pull request holds this very commit
  });

  it('is no without a merged pull request, and throws when the remote cannot be read', async () => {
    const tip = leftover([withLine(4, 'five')]);
    await expect(branchContentIsMerged(host, tip, [])).resolves.toBe(false);
    git(host, 'remote', 'set-url', 'origin', join(root, 'gone.git'));
    await expect(branchContentIsMerged(host, tip, [7])).rejects.toThrow();
  });

  it('writes no ref, no FETCH_HEAD and no file', async () => {
    const tip = leftover([withLine(4, 'five')]);
    const state = () => [git(host, 'for-each-ref'), git(host, 'status', '--porcelain'), git(host, 'rev-parse', 'HEAD'), existsSync(join(host, '.git/FETCH_HEAD')), readFileSync(join(host, 'a.txt'), 'utf8')];
    const before = state();
    await expect(branchContentIsMerged(host, tip, [7])).resolves.toBe(true);
    expect(state()).toEqual(before);
  });
});
