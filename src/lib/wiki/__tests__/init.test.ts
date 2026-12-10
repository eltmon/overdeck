import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { extractLinks, resolveWikiHref } from '../format.js';
import { initWiki } from '../init.js';
import { isWikiRoot } from '../scan.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wiki-init-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function read(relPath: string): Promise<string> {
  return readFile(join(dir, relPath), 'utf8');
}

describe('initWiki', () => {
  it('creates the folders and files in an empty directory', async () => {
    const result = await initWiki(dir, { today: '2026-01-01' });

    expect(result.created.sort()).toEqual(['CLAUDE.md', 'index.md', 'log.md', 'wiki/toc.md'].sort());
    expect(result.skipped).toEqual([]);
    expect(await isWikiRoot(dir)).toBe(true);
  });

  it('never overwrites an existing file', async () => {
    await writeFile(join(dir, 'index.md'), 'Custom content.\n', 'utf8');

    const result = await initWiki(dir, { today: '2026-01-01' });

    expect(result.skipped).toContain('index.md');
    expect(result.created).not.toContain('index.md');
    expect(await read('index.md')).toBe('Custom content.\n');
  });

  it('writes AGENTS.md when asked', async () => {
    const result = await initWiki(dir, { schemaFile: 'AGENTS.md', today: '2026-01-01' });

    expect(result.created).toContain('AGENTS.md');
    const text = await read('AGENTS.md');
    expect(text.length).toBeGreaterThan(0);
  });

  it('the scaffold links the reading path first', async () => {
    await initWiki(dir, { today: '2026-01-01' });

    const indexText = await read('index.md');
    const links = extractLinks(indexText);

    expect(links.length).toBeGreaterThan(0);
    expect(resolveWikiHref('index.md', links[0].href)).toBe('wiki/toc.md');
    expect(indexText).toContain('Start here');
  });

  it('the schema names the citation format and the no-secrets rule', async () => {
    await initWiki(dir, { today: '2026-01-01' });

    const schemaText = await read('CLAUDE.md');
    expect(schemaText).toContain('(src:');
    expect(schemaText).toContain('No secrets');
  });
});
