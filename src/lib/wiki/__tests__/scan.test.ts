import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { findWikiRoots, isWikiRoot, scanWiki } from '../scan.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wiki-scan-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function write(relPath: string, content: string): Promise<void> {
  const full = join(dir, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf8');
}

describe('isWikiRoot', () => {
  it('isWikiRoot needs both index.md and log.md', async () => {
    expect(await isWikiRoot(dir)).toBe(false);
    await write('index.md', '# Index\n');
    expect(await isWikiRoot(dir)).toBe(false);
    await write('log.md', '# Log\n');
    expect(await isWikiRoot(dir)).toBe(true);
  });
});

describe('findWikiRoots', () => {
  it('findWikiRoots finds a nested wiki and does not descend into it or into node_modules', async () => {
    await write('sub/wiki-a/index.md', '# Index\n');
    await write('sub/wiki-a/log.md', '# Log\n');
    await write('sub/wiki-a/wiki/toc.md', '# Reading path\n');
    await write('node_modules/pkg/index.md', '# Fake\n');
    await write('node_modules/pkg/log.md', '# Fake\n');

    const roots = await findWikiRoots(dir);

    expect(roots).toEqual([{ basePath: 'sub/wiki-a', kind: 'karpathy' }]);
  });
});

describe('scanWiki', () => {
  it('scanWiki throws for a folder that is not a wiki root', async () => {
    await expect(scanWiki(dir)).rejects.toThrow(`Not a wiki root: ${dir}`);
  });

  it('scanWiki lists pages and excludes index, log, schema files, the reading path and raw/', async () => {
    await write('index.md', '# Index\n');
    await write('log.md', '# Log\n');
    await write('CLAUDE.md', '# Schema\n');
    await write('wiki/toc.md', '# Reading path\n');
    await write('wiki/a.md', '# Page A\n');
    await write('raw/notes/x.md', '- claim (src: y, 2026-01-01)\n');

    const scan = await scanWiki(dir);

    expect(scan.pages.map((p) => p.path)).toEqual(['wiki/a.md']);
  });

  it('scanWiki reports kind okf when index.md has the OKF marker', async () => {
    await write('index.md', '# Index\n\n<!-- OKF:INDEX:BEGIN -->\n<!-- OKF:INDEX:END -->\n');
    await write('log.md', '# Log\n');

    const scan = await scanWiki(dir);
    expect(scan.kind).toBe('okf');
  });

  it('scanWiki resolves links between pages and ignores navigation footers', async () => {
    await write('index.md', '# Index\n\n[A](wiki/a.md)\n');
    await write('log.md', '# Log\n');
    await write(
      'wiki/a.md',
      [
        '# Page A',
        '',
        '[B](b.md)',
        '',
        '<!-- NAV:BEGIN -->',
        '---',
        '[Contents](toc.md)',
        '<!-- NAV:END -->',
        '',
      ].join('\n'),
    );
    await write('wiki/b.md', '# Page B\n');

    const scan = await scanWiki(dir);

    expect(scan.links).toEqual(
      expect.arrayContaining([
        { from: 'index.md', to: 'wiki/a.md', line: 3 },
        { from: 'wiki/a.md', to: 'wiki/b.md', line: 3 },
      ]),
    );
    expect(scan.links.some((l) => l.to === 'wiki/toc.md')).toBe(false);
  });

  it('scanWiki returns toc null with no reading path file', async () => {
    await write('index.md', '# Index\n');
    await write('log.md', '# Log\n');

    const scan = await scanWiki(dir);
    expect(scan.toc).toBeNull();
  });
});
