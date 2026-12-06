/**
 * PAN-5687 F-6: the workspace clean preview compared each code file with its
 * committed copy through `git show ${ref}:${relativePath}` in a shell, so a
 * file name from a contributor's branch ran as a command when the operator
 * opened the preview. `readCommittedFile` uses argv-only git.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readCommittedFile } from '../routes/workspaces/stash-clean.js';

const GIT = ['-c', 'user.email=t@t', '-c', 'user.name=t'];
let repo: string;

function git(...args: string[]): void {
  execFileSync('git', [...GIT, ...args], { cwd: repo, stdio: 'ignore' });
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'pan-5687-f6-'));
  git('init', '-q', '-b', 'main');
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe('readCommittedFile', () => {
  it('never runs a file name as a shell command', async () => {
    // The old shell form ran in the repo (cwd), so a relative marker lands there.
    const marker = join(repo, 'pwned');
    const hostile = 'a;touch pwned;b.ts';
    await writeFile(join(repo, hostile), 'export const a = 1;\n');
    git('add', '.');
    git('commit', '-q', '-m', 'hostile name');

    const content = await readCommittedFile(repo, 'feature/pan-1', hostile);

    expect(existsSync(marker)).toBe(false);
    expect(content).toBe('export const a = 1;\n');
  });

  it('compares against the feature branch when it exists', async () => {
    await writeFile(join(repo, 'f.ts'), 'main\n');
    git('add', '.');
    git('commit', '-q', '-m', 'main');
    git('checkout', '-q', '-b', 'feature/pan-1');
    await writeFile(join(repo, 'f.ts'), 'feature\n');
    git('commit', '-q', '-am', 'feature');
    git('checkout', '-q', 'main');

    expect(await readCommittedFile(repo, 'feature/pan-1', 'f.ts')).toBe('feature\n');
    expect(await readCommittedFile(repo, 'feature/pan-2', 'f.ts')).toBe('main\n');
  });

  it('throws for a file git does not have, so the caller counts it as new', async () => {
    await writeFile(join(repo, 'f.ts'), 'x\n');
    git('add', '.');
    git('commit', '-q', '-m', 'x');
    await expect(readCommittedFile(repo, 'feature/pan-1', 'missing.ts')).rejects.toThrow();
  });
});
