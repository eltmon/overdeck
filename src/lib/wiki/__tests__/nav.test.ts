import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NAV_BEGIN } from '../format.js';
import { syncNav } from '../nav.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wiki-nav-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function write(relPath: string, content: string): Promise<void> {
  const full = join(dir, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf8');
}

async function read(relPath: string): Promise<string> {
  return readFile(join(dir, relPath), 'utf8');
}

async function writeBasicWiki(): Promise<void> {
  await write('index.md', '# Index\n\n[Reading path](wiki/toc.md)\n');
  await write('log.md', '# Log\n');
  await write(
    'wiki/toc.md',
    ['# Reading path', '', '## Part One', '', '1. [Intro](intro.md) — the intro', '2. [Middle](sub/middle.md) — the middle', '3. [End](end.md) — the end', ''].join('\n'),
  );
  await write('wiki/intro.md', '# Intro\n');
  await write('wiki/sub/middle.md', '# Middle\n');
  await write('wiki/end.md', '# End\n');
}

describe('syncNav', () => {
  it('writes Previous, Contents and Next in reading path order', async () => {
    await writeBasicWiki();

    const result = await syncNav(dir);

    expect(result.changed.sort()).toEqual(['wiki/end.md', 'wiki/intro.md', 'wiki/sub/middle.md'].sort());
    const middleText = await read('wiki/sub/middle.md');
    expect(middleText).toBe(
      [
        '# Middle',
        '',
        NAV_BEGIN,
        '---',
        'Previous: [Intro](../intro.md) | [Contents](../toc.md) | Next: [End](../end.md)',
        '<!-- NAV:END -->',
        '',
      ].join('\n'),
    );
  });

  it('the first page has no Previous and the last has no Next', async () => {
    await writeBasicWiki();

    await syncNav(dir);

    const introText = await read('wiki/intro.md');
    expect(introText).not.toContain('Previous:');
    expect(introText).toContain('[Contents](toc.md) | Next: [Middle](sub/middle.md)');

    const endText = await read('wiki/end.md');
    expect(endText).not.toContain('Next:');
    expect(endText).toContain('Previous: [Middle](sub/middle.md) | [Contents](toc.md)');
  });

  it('a second run changes nothing', async () => {
    await writeBasicWiki();

    await syncNav(dir);
    const second = await syncNav(dir);

    expect(second.changed).toEqual([]);
  });

  it('check reports changes and writes no file', async () => {
    await writeBasicWiki();
    const before = await read('wiki/intro.md');

    const result = await syncNav(dir, { check: true });

    expect(result.changed.length).toBeGreaterThan(0);
    const after = await read('wiki/intro.md');
    expect(after).toBe(before);
  });

  it('reports a page missing from the reading path and leaves it untouched', async () => {
    await writeBasicWiki();
    await write('wiki/orphan.md', '# Orphan\n');
    const before = await read('wiki/orphan.md');

    const result = await syncNav(dir);

    expect(result.missingFromToc).toEqual(['wiki/orphan.md']);
    const after = await read('wiki/orphan.md');
    expect(after).toBe(before);
  });

  it('reports a reading path entry whose file does not exist', async () => {
    await writeBasicWiki();
    await write(
      'wiki/toc.md',
      [
        '# Reading path',
        '',
        '## Part One',
        '',
        '1. [Intro](intro.md) — the intro',
        '2. [Middle](sub/middle.md) — the middle',
        '3. [End](end.md) — the end',
        '4. [Ghost](ghost.md) — a page that does not exist',
        '',
      ].join('\n'),
    );

    const result = await syncNav(dir);

    expect(result.missingFiles).toEqual(['wiki/ghost.md']);
  });

  it('replaces a stale footer instead of adding a second one', async () => {
    await writeBasicWiki();
    await write(
      'wiki/sub/middle.md',
      ['# Middle', '', NAV_BEGIN, '---', 'Previous: [Stale](../stale.md) | [Contents](../toc.md)', '<!-- NAV:END -->', ''].join('\n'),
    );

    await syncNav(dir);

    const text = await read('wiki/sub/middle.md');
    expect(text.match(/<!-- NAV:BEGIN -->/g)).toHaveLength(1);
    expect(text).not.toContain('Stale');
  });

  it('throws when there is no reading path file', async () => {
    await write('index.md', '# Index\n');
    await write('log.md', '# Log\n');

    await expect(syncNav(dir)).rejects.toThrow('No reading path: create wiki/toc.md first');
  });
});
