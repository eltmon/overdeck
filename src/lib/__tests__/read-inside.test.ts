/** PAN-8250 WI-2: a file is read only when the open handle lies inside the given folders. Real trees. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { realpath as fsRealpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readFileInside } from '../read-inside.js';

const trees: string[] = [];
afterEach(() => {
  for (const tree of trees.splice(0)) rmSync(tree, { recursive: true, force: true });
});

function tree() {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'read-inside-'));
  trees.push(base);
  const root = join(base, 'root');
  const outside = join(base, 'root-beside');
  mkdirSync(join(root, 'd'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, 'd', 'a.txt'), 'inside');
  writeFileSync(join(outside, 'a.txt'), 'outside');
  return { base, root, outside };
}

describe.each([
  { name: 'with /proc/self/fd', procFd: process.platform === 'linux' },
  { name: 'without /proc', procFd: false },
])('readFileInside $name', ({ procFd }) => {
  const read = (path: string, roots: readonly string[], max = 100) => readFileInside(path, roots, max, { procFd });

  it('reads a file below one of the folders, also when the folder is named through a link', async () => {
    const { base, root } = tree();
    symlinkSync(root, join(base, 'named'));
    const file = { ok: true, location: join(root, 'd', 'a.txt'), bytes: Buffer.from('inside') };
    expect(await read(join(root, 'd', 'a.txt'), [join(base, 'gone'), root])).toEqual(file);
    expect(await read(join(root, 'd', 'a.txt'), [join(base, 'named')])).toEqual(file);
  });

  it('refuses a file outside, a link that leads out, and one below a linked folder that leads out', async () => {
    const { root, outside } = tree();
    symlinkSync(join(outside, 'a.txt'), join(root, 'link.txt'));
    symlinkSync(outside, join(root, 'folder'));
    for (const path of [join(outside, 'a.txt'), join(root, '..', 'root-beside', 'a.txt'), join(root, 'link.txt'), join(root, 'folder', 'a.txt')]) {
      expect(await read(path, [root]), path).toEqual({ ok: false, why: 'outside' });
    }
    expect(await read(join(root, 'd', 'a.txt'), [])).toEqual({ ok: false, why: 'outside' });
  });

  it('calls a path without a file missing: nothing there, a folder, and a FIFO, which it does not wait for', async () => {
    const { root } = tree();
    execFileSync('mkfifo', [join(root, 'pipe')]);
    for (const path of [join(root, 'gone.txt'), join(root, 'd'), join(root, 'pipe'), join(root, 'a\0b')]) expect(await read(path, [root]), path).toEqual({ ok: false, why: 'missing' });
  });

  it('refuses a file above the limit, and takes one of exactly the limit', async () => {
    const { root } = tree();
    expect(await read(join(root, 'd', 'a.txt'), [root], 5)).toEqual({ ok: false, why: 'too_big' });
    expect(await read(join(root, 'd', 'a.txt'), [root], 6)).toMatchObject({ ok: true });
  });

  it('judges the open file, not its name: a folder that is exchanged after the first look brings nothing', async () => {
    const { root, outside } = tree();
    const file = join(root, 'd', 'a.txt');
    let swapped = false;
    const realpath = async (path: string) => {
      const resolved = await fsRealpath(path);
      if (path === file && !swapped) {
        swapped = true;
        renameSync(join(root, 'd'), join(root, 'd.real'));
        symlinkSync(outside, join(root, 'd'));
      }
      return resolved;
    };
    expect(await readFileInside(file, [root], 100, { procFd, realpath })).toEqual({ ok: false, why: 'outside' });
    expect(swapped).toBe(true);
  });
});
