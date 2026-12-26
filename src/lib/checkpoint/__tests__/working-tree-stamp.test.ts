/** PAN-5972: the stamp changes with every change a checkpoint would record. Real git. */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { workingTreeStamp } from '../working-tree-stamp.js';

let repo: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = (path: string, text: string) => writeFileSync(join(repo, path), text);

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5972-stamp-')));
  git('init', '-q', '-b', 'main');
  write('clean.txt', 'c\n');
  write('a file.txt', 'one\ntwo\nthree\nfour\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  write('dirty.txt', 'x1\n');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(repo, { recursive: true, force: true });
});

describe('workingTreeStamp', () => {
  it('stays the same while nothing changes', async () => {
    const first = await workingTreeStamp(repo);
    expect(first).not.toBeNull();
    expect(await workingTreeStamp(repo)).toBe(first);
  });

  it.each<[string, () => void]>([
    ['an edit of a clean file', () => write('clean.txt', 'd\n')],
    ['a same-size edit of a file already listed', () => write('dirty.txt', 'x2\n')],
    ['a new file', () => write('new.txt', '')],
    ['a deleted file', () => rmSync(join(repo, 'clean.txt'))],
    ['a mode change', () => chmodSync(join(repo, 'dirty.txt'), 0o755)],
    ['a commit', () => { git('add', '.'); git('commit', '-q', '-m', 'work'); }],
  ])('changes after %s', async (_name, change) => {
    const before = await workingTreeStamp(repo);
    change();
    expect(await workingTreeStamp(repo)).not.toBe(before);
  });

  it('follows a further edit of a renamed file whose name has a space', async () => {
    git('mv', 'a file.txt', 'b file.txt');
    const renamed = await workingTreeStamp(repo);
    write('b file.txt', 'one\ntwo\nthree\nfive\n');
    const edited = await workingTreeStamp(repo);
    expect(edited).not.toBe(renamed);
    write('b file.txt', 'one\ntwo\nthree\nnine\n');
    expect(await workingTreeStamp(repo)).not.toBe(edited);
  });

  it('cannot tell for a folder without a repository or a repository without a commit', async () => {
    rmSync(join(repo, '.git'), { recursive: true });
    expect(await workingTreeStamp(repo)).toBeNull();
    git('init', '-q');
    expect(await workingTreeStamp(repo)).toBeNull();
  });
});
