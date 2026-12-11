import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveInsideWiki } from '../paths.js';

let dir: string;
let root: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'viewer-paths-')));
  root = join(dir, 'wiki-root');
  await mkdir(join(root, 'wiki'), { recursive: true });
  await mkdir(join(root, '.git'));
  await writeFile(join(root, 'index.md'), '# Home\n');
  await writeFile(join(root, 'wiki', 'a.md'), '# A\n');
  await writeFile(join(root, '.git', 'config'), '[core]\n');
  await writeFile(join(dir, 'secret.txt'), 'secret\n');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('resolveInsideWiki', () => {
  it('resolves a file inside the root', async () => {
    await expect(resolveInsideWiki(root, 'wiki/a.md')).resolves.toBe(join(root, 'wiki', 'a.md'));
  });

  it('refuses .., an absolute path, a backslash and an empty path', async () => {
    await expect(resolveInsideWiki(root, '../secret.txt')).resolves.toBeNull();
    await expect(resolveInsideWiki(root, 'wiki/../../secret.txt')).resolves.toBeNull();
    await expect(resolveInsideWiki(root, join(dir, 'secret.txt'))).resolves.toBeNull();
    await expect(resolveInsideWiki(root, 'wiki\\a.md')).resolves.toBeNull();
    await expect(resolveInsideWiki(root, '')).resolves.toBeNull();
    await expect(resolveInsideWiki(root, 'wiki/a.md\0')).resolves.toBeNull();
  });

  it('refuses a dot segment', async () => {
    await expect(resolveInsideWiki(root, '.git/config')).resolves.toBeNull();
    await expect(resolveInsideWiki(root, 'wiki/./a.md')).resolves.toBeNull();
  });

  it('refuses a symlink that leaves the root', async () => {
    await symlink(join(dir, 'secret.txt'), join(root, 'wiki', 'out.md'));
    await expect(resolveInsideWiki(root, 'wiki/out.md')).resolves.toBeNull();
  });

  it('refuses a symlink that leads into a dot folder', async () => {
    await symlink(join(root, '.git', 'config'), join(root, 'wiki', 'config.md'));
    await expect(resolveInsideWiki(root, 'wiki/config.md')).resolves.toBeNull();
  });

  it('returns null for a missing file', async () => {
    await expect(resolveInsideWiki(root, 'wiki/missing.md')).resolves.toBeNull();
  });
});
