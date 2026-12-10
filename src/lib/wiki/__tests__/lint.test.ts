import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { syncGallery } from '../artifacts/gallery.js';
import { readManifest, writeManifest } from '../artifacts/manifest.js';
import { recordObservation } from '../artifacts/observe.js';
import type { DiagramEntry } from '../artifacts/types.js';
import { lintWiki, type WikiFinding } from '../lint.js';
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

const CAPTION_V1 = '*Figure: The flow. Source: [Demo](https://example.com/demo), version v1.*';

function diagramEntry(id: string, extra: Partial<DiagramEntry> = {}): DiagramEntry {
  return {
    id,
    file: `diagrams/demo/${id}.svg`,
    title: `Title ${id}`,
    source_slug: 'demo',
    source_version: 'v1',
    source_title: 'Demo',
    source_url: 'https://example.com/demo',
    source_date: '2026-12-01',
    method: 'copied',
    content_hash: 'sha256:00',
    pages: ['wiki/intro.md'],
    status: 'current',
    alt: `Alt ${id}`,
    needs_review: false,
    ...extra,
  };
}

/** A wiki whose two diagrams are placed, captioned, current, reviewed and in a gallery on the reading path. */
async function writeDiagramWiki(): Promise<void> {
  await write('index.md', '# Index\n\n**Start here:** [the reading path](wiki/toc.md).\n');
  await write('log.md', '# Log\n');
  await write('raw/source.md', '# Source\n');
  await write(
    'wiki/toc.md',
    ['# Reading path', '', '## Part One', '', '1. [Intro](intro.md) — the intro', '2. [Diagrams](diagrams.md) — every diagram', ''].join('\n'),
  );
  await write(
    'wiki/intro.md',
    [
      `${PAGE_FRONT_MATTER}# Intro`,
      '',
      '![A box with an arrow to a circle](assets/diagrams/demo/demo-01.svg)',
      CAPTION_V1,
      '',
      '<!-- diagram: demo-02 -->',
      '```mermaid',
      'graph TD',
      '  A --> B',
      '```',
      CAPTION_V1,
      '',
    ].join('\n'),
  );
  await write('wiki/assets/diagrams/demo/demo-01.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
  await write('wiki/assets/diagrams/demo/demo-02.mmd', 'graph TD\n  A --> B\n');
  await writeManifest(dir, {
    version: 1,
    diagrams: [diagramEntry('demo-01'), diagramEntry('demo-02', { method: 'source', file: 'diagrams/demo/demo-02.mmd' })],
  });
  await syncGallery(dir);
  await syncNav(dir);
}

async function editManifest(edit: (diagrams: DiagramEntry[]) => void): Promise<void> {
  const manifest = await readManifest(dir);
  edit(manifest.diagrams);
  await writeManifest(dir, manifest);
}

async function editIntro(from: string, to: string): Promise<void> {
  const text = await read('wiki/intro.md');
  expect(text).toContain(from);
  await write('wiki/intro.md', text.replace(from, to));
}

const assetCodes = (findings: WikiFinding[]) =>
  findings.filter((f) => f.code.startsWith('asset-') || f.code === 'gallery-missing');

function only(findings: WikiFinding[], code: WikiFinding['code']): WikiFinding[] {
  return findings.filter((f) => f.code === code);
}

describe('lintWiki diagram rules', () => {
  const NOW = new Date('2026-12-10T00:00:00Z');

  it('a wiki with no diagrams.yaml has no asset findings', async () => {
    await writeCleanWiki();
    await write('wiki/intro.md', `${PAGE_FRONT_MATTER}# Intro\n\n![x](assets/diagrams/demo/demo-01.svg)\n`);
    await syncNav(dir);
    expect(assetCodes(await lintWiki(dir))).toEqual([]);
  });

  it('a wiki with placed, captioned, current diagrams has no asset findings', async () => {
    await writeDiagramWiki();
    await recordObservation(dir, 'demo', { version: 'v1', updated_at: '2026-12-01T00:00:00Z', now: NOW });
    const findings = await lintWiki(dir, { now: NOW });
    expect(assetCodes(findings)).toEqual([]);
    expect(findings).toEqual([]);
  });

  it('reports asset-missing-file', async () => {
    await writeDiagramWiki();
    await rm(join(dir, 'wiki/assets/diagrams/demo/demo-01.svg'), { force: true });
    expect(only(await lintWiki(dir), 'asset-missing-file')).toEqual([
      expect.objectContaining({ severity: 'error', path: 'wiki/assets/diagrams.yaml', message: expect.stringContaining('demo-01') }),
    ]);
  });

  it('reports asset-untracked', async () => {
    await writeDiagramWiki();
    await write('wiki/assets/diagrams/demo/extra.svg', '<svg/>\n');
    await editIntro('<!-- diagram: demo-02 -->', `![Extra](assets/diagrams/demo/extra.svg)\n${CAPTION_V1}\n\n<!-- diagram: demo-02 -->`);
    await editIntro('# Intro', '# Intro\n\n<!-- diagram: ghost-01 -->\n```mermaid\ngraph TD\n```\n' + CAPTION_V1);
    const found = only(await lintWiki(dir), 'asset-untracked');
    expect(found.map((f) => [f.severity, f.path, f.message])).toEqual([
      ['error', 'wiki/intro.md', 'No manifest entry for diagram marker ghost-01'],
      ['error', 'wiki/intro.md', 'No manifest entry for wiki/assets/diagrams/demo/extra.svg'],
    ]);
  });

  it('reports asset-unused', async () => {
    await writeDiagramWiki();
    await write('wiki/assets/diagrams/demo/demo-03.svg', '<svg/>\n');
    await editManifest((d) => d.push(diagramEntry('demo-03', { pages: [] })));
    expect(only(await lintWiki(dir), 'asset-unused')).toEqual([
      expect.objectContaining({ severity: 'warning', message: 'demo-03 is not embedded on any page' }),
    ]);
  });

  it('reports asset-pages-mismatch', async () => {
    await writeDiagramWiki();
    await editManifest((d) => {
      d[0].pages = ['wiki/other.md'];
    });
    const [found] = only(await lintWiki(dir), 'asset-pages-mismatch');
    expect(found).toMatchObject({ severity: 'error', path: 'wiki/assets/diagrams.yaml' });
    expect(found.message).toContain('pan wiki artifact pages');
  });

  it('reports asset-no-alt', async () => {
    await writeDiagramWiki();
    await editIntro('![A box with an arrow to a circle]', '![]');
    await editManifest((d) => {
      d[1].alt = '';
    });
    const found = only(await lintWiki(dir), 'asset-no-alt');
    expect(found.map((f) => [f.severity, f.path, f.line])).toEqual([
      ['error', 'wiki/assets/diagrams.yaml', undefined],
      ['error', 'wiki/intro.md', 7],
    ]);
  });

  it('reports asset-no-caption', async () => {
    await writeDiagramWiki();
    await editIntro(`circle](assets/diagrams/demo/demo-01.svg)\n${CAPTION_V1}`, 'circle](assets/diagrams/demo/demo-01.svg)\n*Figure: no source.*');
    expect(only(await lintWiki(dir), 'asset-no-caption')).toEqual([
      expect.objectContaining({ severity: 'error', path: 'wiki/intro.md', line: 7 }),
    ]);
  });

  it('reports asset-caption-version', async () => {
    await writeDiagramWiki();
    await editManifest((d) => {
      d[0].source_version = 'v2';
    });
    const [found] = only(await lintWiki(dir), 'asset-caption-version');
    expect(found).toMatchObject({ severity: 'error', path: 'wiki/intro.md', line: 8 });
    expect(found.message).toContain('version v1');
    expect(found.message).toContain('has v2');
    expect(found.message).toContain('pan wiki artifact pages');
  });

  it('reports asset-needs-review', async () => {
    await writeDiagramWiki();
    await editManifest((d) => {
      d[1].needs_review = true;
    });
    expect(only(await lintWiki(dir), 'asset-needs-review')).toEqual([
      expect.objectContaining({ severity: 'warning', message: expect.stringContaining('demo-02') }),
    ]);
  });

  it('reports asset-superseded-embedded', async () => {
    await writeDiagramWiki();
    await editManifest((d) => {
      d[0].status = 'superseded';
    });
    expect(only(await lintWiki(dir), 'asset-superseded-embedded')).toEqual([
      expect.objectContaining({ severity: 'warning', path: 'wiki/intro.md', line: 7 }),
    ]);
  });

  it('reports asset-stale naming both versions', async () => {
    await writeDiagramWiki();
    await recordObservation(dir, 'demo', { version: 'v2', updated_at: '2026-12-09T00:00:00Z', now: NOW });
    const found = only(await lintWiki(dir, { now: NOW }), 'asset-stale');
    expect(found).toHaveLength(2);
    expect(found[0]).toMatchObject({ severity: 'warning', path: 'wiki/assets/diagrams.yaml' });
    expect(found[0].message).toContain('version v1');
    expect(found[0].message).toContain('live version is v2');
  });

  it('reports asset-observation-old once on live.yaml', async () => {
    await writeDiagramWiki();
    await recordObservation(dir, 'demo', { version: 'v1', updated_at: 'x', now: new Date('2026-12-01T00:00:00Z') });
    await recordObservation(dir, 'other', { version: 'o1', updated_at: 'x', now: new Date('2026-12-02T00:00:00Z') });
    expect(only(await lintWiki(dir, { now: NOW }), 'asset-observation-old')).toEqual([
      expect.objectContaining({ severity: 'warning', path: 'raw/artifacts/live.yaml' }),
    ]);
    expect(only(await lintWiki(dir, { now: new Date('2026-12-05T00:00:00Z') }), 'asset-observation-old')).toEqual([]);
  });

  it('reports gallery-missing', async () => {
    await writeDiagramWiki();
    await rm(join(dir, 'wiki/diagrams.md'), { force: true });
    expect(only(await lintWiki(dir), 'gallery-missing')).toEqual([
      expect.objectContaining({ severity: 'error', path: 'wiki/diagrams.md' }),
    ]);
  });
});
