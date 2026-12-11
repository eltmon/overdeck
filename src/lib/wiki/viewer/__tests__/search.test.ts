import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { searchWiki } from '../search.js';

let dir: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'viewer-search-')));
  await mkdir(join(dir, 'wiki'));
  await mkdir(join(dir, '.git'));
  await mkdir(join(dir, 'node_modules'));
  await writeFile(join(dir, 'index.md'), '# Home\n\nWelcome to the wiki.\n');
  await writeFile(join(dir, 'wiki', 'a.md'), '# Alpha\n\nfirst line\n   The Gateway handles traffic.   \nthe gateway again\n');
  await writeFile(join(dir, 'wiki', 'b.mdx'), '# Beta\n\nNo match here.\n');
  await writeFile(join(dir, 'wiki', 'c.markdown'), '# Gamma\nGATEWAY in caps\n');
  await writeFile(join(dir, 'wiki', 'notes.txt'), 'gateway in a text file\n');
  await writeFile(join(dir, '.git', 'gateway.md'), 'gateway in a dot folder\n');
  await writeFile(join(dir, 'node_modules', 'gateway.md'), 'gateway in node_modules\n');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('searchWiki', () => {
  it('finds a word case-insensitively with its line and preview', async () => {
    const hits = await searchWiki(dir, 'gateway');
    expect(hits[0]).toEqual({ path: 'wiki/a.md', line: 4, preview: 'The Gateway handles traffic.' });
  });

  it('returns one hit per file', async () => {
    const hits = await searchWiki(dir, 'GateWay');
    expect(hits.map((hit) => hit.path)).toEqual(['wiki/a.md', 'wiki/c.markdown']);
  });

  it('skips dot folders and non-Markdown files', async () => {
    const paths = (await searchWiki(dir, 'gateway in')).map((hit) => hit.path);
    expect(paths).toEqual(['wiki/c.markdown']);
  });

  it('trims the preview to 200 characters', async () => {
    await writeFile(join(dir, 'wiki', 'long.md'), `needle ${'x'.repeat(400)}\n`);
    const [hit] = await searchWiki(dir, 'needle');
    expect(hit.preview).toHaveLength(200);
  });

  it('an empty query returns nothing', async () => {
    await expect(searchWiki(dir, '')).resolves.toEqual([]);
    await expect(searchWiki(dir, '   ')).resolves.toEqual([]);
  });

  it('stops at the limit', async () => {
    const hits = await searchWiki(dir, '#', { limit: 2 });
    expect(hits.map((hit) => hit.path)).toEqual(['index.md', 'wiki/a.md']);
  });
});
