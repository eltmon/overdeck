import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Another disk that is full: `hooks` can only be copied, and the copy stops after its first file. */
const disk = vi.hoisted(() => ({ isFull: false }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    renameSync: (from: string, to: string) => {
      if (disk.isFull && from.endsWith('dist/hooks')) throw Object.assign(new Error('other disk'), { code: 'EXDEV' });
      fs.renameSync(from, to);
    },
    cpSync: (from: string, to: string) => {
      fs.mkdirSync(to, { recursive: true });
      fs.copyFileSync(join(from, 'a.js'), join(to, 'a.js'));
      throw new Error('disk is full');
    },
  };
});

// @ts-expect-error a plain script without types
import { KEPT, putBack, setAside } from '../../../scripts/kept-dist.mjs';

let root: string;
let dist: string;
let shelf: string;
const write = (path: string, text = path) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const files = (folder: string) => readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1)).sort();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kept-dist-'));
  [dist, shelf] = [join(root, 'dist'), join(root, 'shelf/deep')];
  write('dist/index.js');
});
afterEach(() => { disk.isFull = false; rmSync(root, { recursive: true, force: true }); });

describe('a second build of the CLI (PAN-7828)', () => {
  it('keeps what other steps put into dist while dist is emptied', () => {
    for (const path of ['dist/dashboard/public/index.html', 'dist/okf-viewer/index.html', 'dist/hooks/record-cost-event.js']) write(path);
    setAside(dist, shelf);
    expect(files(dist)).toEqual(['dist/index.js']);
    rmSync(dist, { recursive: true });
    write('dist/index.js', 'new');
    write('dist/hooks/stray.js');
    putBack(dist, shelf);
    expect(files(dist)).toEqual(['dist/dashboard/public/index.html', 'dist/hooks/record-cost-event.js', 'dist/index.js', 'dist/okf-viewer/index.html']);
    expect(readFileSync(join(dist, 'hooks/record-cost-event.js'), 'utf8')).toBe('dist/hooks/record-cost-event.js');
    expect(readFileSync(join(dist, 'index.js'), 'utf8')).toBe('new');
  });

  it('makes nothing up when a folder, or all of dist, is not there', () => {
    write('dist/hooks/a.js');
    setAside(dist, shelf);
    putBack(dist, shelf);
    expect(files(dist)).toEqual(['dist/hooks/a.js', 'dist/index.js']);
    setAside(join(root, 'none'), join(root, 'shelf2'));
    putBack(join(root, 'none'), join(root, 'shelf2'));
    expect(readdirSync(root).sort()).toEqual(['dist', 'shelf']);
  });

  it('puts back what is already aside when one of them cannot be moved', () => {
    for (const name of KEPT) write(`dist/${name}/a.js`);
    write(`shelf/deep/${KEPT.at(-1)}/in-the-way.js`);
    expect(() => setAside(dist, shelf)).toThrow();
    for (const name of KEPT.slice(0, -1)) expect(files(dist)).toContain(`dist/${name}/a.js`);
  });

  it('never puts half a copy back over the source', () => {
    for (const path of ['dist/dashboard/a.js', 'dist/hooks/a.js', 'dist/hooks/b.js']) write(path);
    disk.isFull = true;
    expect(() => setAside(dist, shelf)).toThrow('disk is full');
    expect(files(dist)).toEqual(['dist/dashboard/a.js', 'dist/hooks/a.js', 'dist/hooks/b.js', 'dist/index.js']);
  });
});
