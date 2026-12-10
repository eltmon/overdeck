import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { lintWiki } from '../lint.js';
import { syncNav } from '../nav.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wiki-lint-'));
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

const PAGE_FRONT_MATTER = ['---', 'sources:', '  - raw/source.md', '---', ''].join('\n');

async function writeCleanWiki(): Promise<void> {
  await write('index.md', '# Index\n\n**Start here:** [the reading path](wiki/toc.md).\n');
  await write('log.md', '# Log\n');
  await write('raw/source.md', '# Source\n');
  await write(
    'wiki/toc.md',
    ['# Reading path', '', '## Part One', '', '1. [Intro](intro.md) — the intro', '2. [Middle](sub/middle.md) — the middle', '3. [End](end.md) — the end', ''].join('\n'),
  );
  await write('wiki/intro.md', `${PAGE_FRONT_MATTER}# Intro\n`);
  await write('wiki/sub/middle.md', `${PAGE_FRONT_MATTER}# Middle\n`);
  await write('wiki/end.md', `${PAGE_FRONT_MATTER}# End\n`);
  await syncNav(dir);
}

describe('lintWiki', () => {
  it('a clean wiki has no findings', async () => {
    await writeCleanWiki();

    const findings = await lintWiki(dir);

    expect(findings).toEqual([]);
  });

  it('a wiki with no reading path file produces exactly one missing-from-toc error on index.md', async () => {
    await write('index.md', '# Index\n');
    await write('log.md', '# Log\n');

    const findings = await lintWiki(dir);

    expect(findings).toEqual([
      {
        code: 'missing-from-toc',
        severity: 'error',
        path: 'index.md',
        message: 'No reading path: wiki/toc.md is missing',
      },
    ]);
  });

  it('reports broken-link', async () => {
    await writeCleanWiki();
    await write('wiki/end.md', `${PAGE_FRONT_MATTER}# End\n\n[Ghost](ghost.md)\n`);

    const findings = await lintWiki(dir);

    expect(findings).toContainEqual(expect.objectContaining({ code: 'broken-link', severity: 'error', path: 'wiki/end.md' }));
  });

  it('reports orphan-page', async () => {
    await writeCleanWiki();
    await write('wiki/orphan.md', `${PAGE_FRONT_MATTER}# Orphan\n`);

    const findings = await lintWiki(dir);

    expect(findings).toContainEqual(
      expect.objectContaining({ code: 'orphan-page', severity: 'warning', path: 'wiki/orphan.md' }),
    );
  });

  it('reports missing-from-toc', async () => {
    await writeCleanWiki();
    await write('wiki/orphan.md', `${PAGE_FRONT_MATTER}# Orphan\n`);

    const findings = await lintWiki(dir);

    expect(findings).toContainEqual(
      expect.objectContaining({ code: 'missing-from-toc', severity: 'error', path: 'wiki/orphan.md' }),
    );
  });

  it('reports toc-duplicate', async () => {
    await writeCleanWiki();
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
        '4. [Intro again](intro.md) — duplicate',
        '',
      ].join('\n'),
    );

    const findings = await lintWiki(dir);

    expect(findings).toContainEqual(expect.objectContaining({ code: 'toc-duplicate', severity: 'error', path: 'wiki/toc.md' }));
  });

  it('reports toc-missing-file', async () => {
    await writeCleanWiki();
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
        '4. [Ghost](ghost.md) — missing page',
        '',
      ].join('\n'),
    );

    const findings = await lintWiki(dir);

    expect(findings).toContainEqual(
      expect.objectContaining({ code: 'toc-missing-file', severity: 'error', path: 'wiki/toc.md' }),
    );
  });

  it('reports toc-numbering', async () => {
    await writeCleanWiki();
    await write(
      'wiki/toc.md',
      [
        '# Reading path',
        '',
        '## Part One',
        '',
        '1. [Intro](intro.md) — the intro',
        '5. [Middle](sub/middle.md) — the middle',
        '3. [End](end.md) — the end',
        '',
      ].join('\n'),
    );

    const findings = await lintWiki(dir);

    expect(findings).toContainEqual(
      expect.objectContaining({ code: 'toc-numbering', severity: 'warning', path: 'wiki/toc.md' }),
    );
  });

  it('reports nav-stale and writes no file', async () => {
    await write('index.md', '# Index\n\n**Start here:** [the reading path](wiki/toc.md).\n');
    await write('log.md', '# Log\n');
    await write('raw/source.md', '# Source\n');
    await write(
      'wiki/toc.md',
      ['# Reading path', '', '## Part One', '', '1. [Intro](intro.md) — the intro', '2. [End](end.md) — the end', ''].join('\n'),
    );
    await write('wiki/intro.md', `${PAGE_FRONT_MATTER}# Intro\n`);
    await write('wiki/end.md', `${PAGE_FRONT_MATTER}# End\n`);
    const before = await read('wiki/intro.md');

    const findings = await lintWiki(dir);

    expect(findings).toContainEqual(expect.objectContaining({ code: 'nav-stale', severity: 'error', path: 'wiki/intro.md' }));
    const after = await read('wiki/intro.md');
    expect(after).toBe(before);
  });

  it('reports index-toc-link', async () => {
    await writeCleanWiki();
    await write('index.md', '# Index\n\n[Intro](wiki/intro.md)\n');

    const findings = await lintWiki(dir);

    expect(findings).toContainEqual(expect.objectContaining({ code: 'index-toc-link', severity: 'error', path: 'index.md' }));
  });

  it('reports page-without-source', async () => {
    await write('index.md', '# Index\n\n**Start here:** [the reading path](wiki/toc.md).\n');
    await write('log.md', '# Log\n');
    await write('wiki/toc.md', ['# Reading path', '', '## Part One', '', '1. [Page](page.md) — a page', ''].join('\n'));
    await write('wiki/page.md', '# Page\n');
    await syncNav(dir);

    const findings = await lintWiki(dir);

    expect(findings).toContainEqual(
      expect.objectContaining({ code: 'page-without-source', severity: 'warning', path: 'wiki/page.md' }),
    );
  });

  it('reports note-claim-without-source', async () => {
    await write('index.md', '# Index\n\n**Start here:** [the reading path](wiki/toc.md).\n');
    await write('log.md', '# Log\n');
    await write('wiki/toc.md', ['# Reading path', '', '## Part One', '', '1. [Page](page.md) — a page', ''].join('\n'));
    await write('wiki/page.md', `${PAGE_FRONT_MATTER}# Page\n`);
    await write('raw/notes/x.md', '- claim without a source\n');
    await syncNav(dir);

    const findings = await lintWiki(dir);

    expect(findings).toContainEqual(
      expect.objectContaining({ code: 'note-claim-without-source', severity: 'warning', path: 'raw/notes/x.md', line: 1 }),
    );
  });

  it('stale-page respects the staleDays option', async () => {
    const now = new Date('2026-03-01T00:00:00Z');
    const updated = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    await write('index.md', '# Index\n\n**Start here:** [the reading path](wiki/toc.md).\n');
    await write('log.md', '# Log\n');
    await write('wiki/toc.md', ['# Reading path', '', '## Part One', '', '1. [Page](page.md) — a page', ''].join('\n'));
    await write('wiki/page.md', ['---', `updated: ${updated}`, 'sources:', '  - raw/source.md', '---', '# Page', ''].join('\n'));
    await write('raw/source.md', '# Source\n');
    await syncNav(dir);

    const defaultFindings = await lintWiki(dir, { now });
    expect(defaultFindings.some((f) => f.code === 'stale-page')).toBe(false);

    const strictFindings = await lintWiki(dir, { now, staleDays: 30 });
    expect(strictFindings).toContainEqual(
      expect.objectContaining({ code: 'stale-page', severity: 'warning', path: 'wiki/page.md' }),
    );
  });

  it('reports secret-suspected naming the pattern and never the value', async () => {
    const fakeKey = ['sk', 'ant', 'k'.repeat(24)].join('-');

    await write('index.md', '# Index\n\n**Start here:** [the reading path](wiki/toc.md).\n');
    await write('log.md', '# Log\n');
    await write('wiki/toc.md', ['# Reading path', '', '## Part One', '', '1. [Page](page.md) — a page', ''].join('\n'));
    await write('wiki/page.md', `${PAGE_FRONT_MATTER}# Page\n`);
    await write('raw/notes/x.md', `- a note mentioning a key ${fakeKey} (src: somewhere, 2026-01-01)\n`);
    await syncNav(dir);

    const findings = await lintWiki(dir);

    const found = findings.find((f) => f.code === 'secret-suspected' && f.path === 'raw/notes/x.md');
    expect(found).toBeDefined();
    expect(found?.message).toContain('api-key');
    expect(found?.message).not.toContain(fakeKey);
  });
});
