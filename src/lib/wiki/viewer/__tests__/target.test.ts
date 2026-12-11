import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ViewerTargetError, resolveViewerTarget } from '../target.js';

let dir: string;

async function makeWiki(root: string): Promise<void> {
  await mkdir(join(root, 'wiki'), { recursive: true });
  await writeFile(join(root, 'index.md'), '# Home\n');
  await writeFile(join(root, 'log.md'), '# Log\n');
  await writeFile(join(root, 'wiki', 'a.md'), '# A\n');
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'viewer-target-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('resolveViewerTarget', () => {
  it('accepts a wiki root', async () => {
    await makeWiki(dir);
    await expect(resolveViewerTarget(dir, '/')).resolves.toEqual({ rootDir: dir });
  });

  it('opens a page file on its wiki and names the page', async () => {
    await makeWiki(dir);
    await expect(resolveViewerTarget(join(dir, 'wiki', 'a.md'), '/')).resolves.toEqual({
      rootDir: dir,
      page: 'wiki/a.md',
    });
  });

  it('finds the wiki of a page more than 20 folders below it', async () => {
    await makeWiki(dir);
    const deep = join(dir, ...Array.from({ length: 25 }, (_, i) => `d${i}`));
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, 'page.md'), '# Deep\n');
    const page = `${Array.from({ length: 25 }, (_, i) => `d${i}`).join('/')}/page.md`;
    await expect(resolveViewerTarget(join(deep, 'page.md'), '/')).resolves.toEqual({ rootDir: dir, page });
  });

  it("a wiki's index.md opens the home page", async () => {
    await makeWiki(dir);
    await expect(resolveViewerTarget(join(dir, 'index.md'), '/')).resolves.toEqual({ rootDir: dir });
  });

  it('follows a .okf.yml file to its bundle', async () => {
    const bundle = join(dir, 'knowledge');
    await makeWiki(bundle);
    await mkdir(join(dir, 'project'));
    await writeFile(join(dir, 'project', '.okf.yml'), 'bundle: ../knowledge\n');
    await expect(resolveViewerTarget(join(dir, 'project', '.okf.yml'), '/')).resolves.toEqual({ rootDir: bundle });
  });

  it("follows a folder's .okf.yml", async () => {
    const bundle = join(dir, 'knowledge');
    await makeWiki(bundle);
    await mkdir(join(dir, 'project'));
    await writeFile(join(dir, 'project', '.okf.yml'), 'bundle: ../knowledge\n');
    await expect(resolveViewerTarget('project', dir)).resolves.toEqual({ rootDir: bundle });
  });

  it('finds the single wiki below a folder', async () => {
    await makeWiki(join(dir, 'docs', 'wiki-root'));
    await expect(resolveViewerTarget(dir, '/')).resolves.toEqual({ rootDir: join(dir, 'docs', 'wiki-root') });
  });

  it('rejects a folder with two wikis and lists them', async () => {
    await makeWiki(join(dir, 'one'));
    await makeWiki(join(dir, 'two'));
    const result = resolveViewerTarget(dir, '/');
    await expect(result).rejects.toBeInstanceOf(ViewerTargetError);
    await expect(result).rejects.toThrow(/Several wikis under .*: one, two\. Pass one of them\./);
  });

  it('rejects a folder with no wiki', async () => {
    await writeFile(join(dir, 'notes.md'), '# Notes\n');
    const result = resolveViewerTarget(dir, '/');
    await expect(result).rejects.toBeInstanceOf(ViewerTargetError);
    await expect(result).rejects.toThrow('index.md and log.md');
  });

  it('rejects a missing path', async () => {
    await expect(resolveViewerTarget(join(dir, 'nope'), '/')).rejects.toThrow(`No such file or folder: ${join(dir, 'nope')}`);
  });

  it('rejects a .okf.yml whose bundle is not a wiki root', async () => {
    await mkdir(join(dir, 'knowledge'));
    await writeFile(join(dir, '.okf.yml'), 'bundle: knowledge\n');
    const result = resolveViewerTarget(join(dir, '.okf.yml'), '/');
    await expect(result).rejects.toBeInstanceOf(ViewerTargetError);
    await expect(result).rejects.toThrow(`The bundle ${join(dir, 'knowledge')} named by ${join(dir, '.okf.yml')} has no index.md and log.md.`);
  });

  it('no argument means the current folder', async () => {
    await makeWiki(dir);
    await expect(resolveViewerTarget(undefined, dir)).resolves.toEqual({ rootDir: dir });
  });
});
