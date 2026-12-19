/**
 * PAN-6712 WI-1: tracked-file listing, the bounded text reader and the
 * test-path rule.
 *
 * Fixture git calls run isolated from the session running the tests (agent
 * git guard stripped from PATH, clean identity); the code under test runs
 * with process.env.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isTestPath, listTrackedFiles, makeReadText } from '../repo-files.js';
import { MAX_SOURCE_BYTES } from '../types.js';

const fixtureEnv: NodeJS.ProcessEnv = (() => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':'),
    OVERDECK_PAN_GIT_OP: '1',
    GIT_AUTHOR_NAME: 'arch-map', GIT_AUTHOR_EMAIL: 'arch-map@example.test',
    GIT_COMMITTER_NAME: 'arch-map', GIT_COMMITTER_EMAIL: 'arch-map@example.test',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
  };
  delete env.OVERDECK_AGENT_ID;
  delete env.OVERDECK_CONVERSATION;
  return env;
})();

let root: string;
let repo: string;

function git(args: string[]): void {
  execFileSync('git', args, { cwd: repo, env: fixtureEnv, stdio: ['ignore', 'pipe', 'pipe'] });
}

function write(path: string, content: string): void {
  const file = join(repo, path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6712-repo-files-'));
  repo = join(root, 'repo');
  execFileSync('git', ['init', '--quiet', '-b', 'main', repo], { env: fixtureEnv, stdio: 'ignore' });
  write('.gitignore', 'node_modules/\n');
  write('src/committed.ts', 'export const a = 1;\n');
  git(['add', '--', '.gitignore', 'src/committed.ts']);
  git(['commit', '--quiet', '-m', 'base']);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('listTrackedFiles', () => {
  it('lists committed and staged files and omits ignored and untracked ones', async () => {
    write('src/staged.ts', 'export const b = 2;\n');
    git(['add', '--', 'src/staged.ts']);
    write('node_modules/x/package.json', '{"name":"x"}\n');
    write('untracked.txt', 'loose\n');

    expect(await listTrackedFiles(repo)).toEqual(['.gitignore', 'src/committed.ts', 'src/staged.ts']);
  });

  it('returns null for a missing directory', async () => {
    expect(await listTrackedFiles(join(root, 'missing'))).toBeNull();
  });

  it('returns null for a plain directory that is not a git repo', async () => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    writeFileSync(join(plain, 'a.txt'), 'a\n');
    expect(await listTrackedFiles(plain)).toBeNull();
  });

  it('returns null for a subdirectory of another checkout', async () => {
    expect(await listTrackedFiles(join(repo, 'src'))).toBeNull();
  });
});

describe('makeReadText', () => {
  it('returns the text of a small tracked file', async () => {
    expect(await makeReadText(repo)('src/committed.ts')).toBe('export const a = 1;\n');
  });

  it('returns null for a path that leaves the repo', async () => {
    writeFileSync(join(root, 'x'), 'outside\n');
    const read = makeReadText(repo);
    expect(await read('../x')).toBeNull();
    expect(await read(join(root, 'x'))).toBeNull();
  });

  it('returns null for a missing file and for a directory', async () => {
    const read = makeReadText(repo);
    expect(await read('src/nope.ts')).toBeNull();
    expect(await read('src')).toBeNull();
  });

  it('returns null for a file over 1 MiB', async () => {
    write('big.txt', 'a'.repeat(MAX_SOURCE_BYTES + 1));
    expect(await makeReadText(repo)('big.txt')).toBeNull();
  });
});

describe('isTestPath', () => {
  it.each(['src/__tests__/a.ts', 'tests/x.ts', 'a.test.tsx', 'b.spec.mjs', 'src/__mocks__/m.js', 'lib/test/y.java'])(
    'treats %s as a test path',
    (path) => {
      expect(isTestPath(path)).toBe(true);
    },
  );

  it.each(['src/latest.ts', 'src/testing/a.ts', 'src/contest.ts', 'src/tests.ts'])('treats %s as source', (path) => {
    expect(isTestPath(path)).toBe(false);
  });
});
