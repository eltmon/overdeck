import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { initWiki } from '../../init.js';
import { findEmbeddings, syncManifestPages } from '../embeddings.js';
import { readManifest, writeManifest } from '../manifest.js';
import type { DiagramEntry } from '../types.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wiki-embeddings-'));
  await initWiki(dir, { today: '2026-12-01' });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function write(relPath: string, content: string): Promise<void> {
  const full = join(dir, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf8');
}

function entry(id: string, extra: Partial<DiagramEntry> = {}): DiagramEntry {
  return {
    id,
    file: `diagrams/demo/${id}.svg`,
    title: id,
    source_slug: 'demo',
    source_version: 'v1',
    source_title: 'Demo',
    source_url: 'https://example.com/demo',
    source_date: '2026-12-01',
    method: 'copied',
    content_hash: 'sha256:00',
    pages: [],
    status: 'current',
    alt: '',
    needs_review: false,
    ...extra,
  };
}

const caption = (v: string) => `*Figure: The flow. Source: [Demo](https://example.com/demo), version ${v}.*`;

describe('findEmbeddings', () => {
  it('findEmbeddings reads alt, target and the caption line', async () => {
    await write('wiki/topic/page.md', ['# Page', '', 'Text.', '', '![A box and an arrow](../assets/diagrams/demo/demo-01.svg)', caption('v1'), ''].join('\n'));
    expect(await findEmbeddings(dir)).toEqual([
      {
        page: 'wiki/topic/page.md',
        line: 5,
        form: 'image',
        alt: 'A box and an arrow',
        target: 'wiki/assets/diagrams/demo/demo-01.svg',
        caption: caption('v1'),
        captionLine: 6,
        captionVersion: 'v1',
      },
    ]);
  });

  it('an image with no caption line has caption null', async () => {
    await write('wiki/page.md', ['![x](assets/diagrams/demo/demo-01.svg)', '*Figure: no source.*', '', '![y](assets/diagrams/demo/demo-02.svg)'].join('\n'));
    const found = await findEmbeddings(dir);
    expect(found.map((e) => [e.target, e.caption, e.captionLine, e.captionVersion])).toEqual([
      ['wiki/assets/diagrams/demo/demo-01.svg', null, null, null],
      ['wiki/assets/diagrams/demo/demo-02.svg', null, null, null],
    ]);
  });

  it('ignores images outside the diagrams folder, in code fences and in inline code', async () => {
    await write(
      'wiki/page.md',
      ['![photo](assets/photo.png)', '```', '![x](assets/diagrams/demo/demo-01.svg)', '```', '`![x](assets/diagrams/demo/demo-01.svg)`'].join('\n'),
    );
    expect(await findEmbeddings(dir)).toEqual([]);
  });

  it('a marked mermaid fence is an embedding of its manifest entry, with the caption after the fence', async () => {
    await writeManifest(dir, { version: 1, diagrams: [entry('demo-04', { method: 'source', file: 'diagrams/demo/demo-04.mmd' })] });
    await write('wiki/page.md', ['# Page', '<!-- diagram: demo-04 -->', '```mermaid', 'graph TD', '  A --> B', '```', caption('v1'), ''].join('\n'));
    expect(await findEmbeddings(dir)).toEqual([
      {
        page: 'wiki/page.md',
        line: 2,
        form: 'fence',
        alt: '',
        target: 'wiki/assets/diagrams/demo/demo-04.mmd',
        id: 'demo-04',
        caption: caption('v1'),
        captionLine: 7,
        captionVersion: 'v1',
      },
    ]);
  });

  it('an unmarked mermaid fence is not an embedding', async () => {
    await write('wiki/page.md', ['```mermaid', 'graph TD', '  A --> B', '```', caption('v1')].join('\n'));
    expect(await findEmbeddings(dir)).toEqual([]);
  });

  it('a marker with an unknown id has an empty target', async () => {
    await write('wiki/page.md', ['<!-- diagram: nope-01 -->', '```mermaid', 'graph TD', '```'].join('\n'));
    const [found] = await findEmbeddings(dir);
    expect(found).toMatchObject({ form: 'fence', id: 'nope-01', target: '', caption: null });
  });

  it('does not scan the gallery page', async () => {
    await write('wiki/diagrams.md', ['![x](assets/diagrams/demo/demo-01.svg)', caption('v1')].join('\n'));
    expect(await findEmbeddings(dir)).toEqual([]);
  });
});

describe('syncManifestPages', () => {
  it('syncManifestPages rewrites pages and reports the changed ids', async () => {
    await writeManifest(dir, {
      version: 1,
      diagrams: [entry('demo-01', { pages: ['wiki/gone.md'] }), entry('demo-02'), entry('demo-03', { pages: ['wiki/b.md'] })],
    });
    await write('wiki/b.md', ['![one](assets/diagrams/demo/demo-01.svg)', caption('v1'), '![three](assets/diagrams/demo/demo-03.svg)'].join('\n'));
    await write('wiki/a.md', ['![one](assets/diagrams/demo/demo-01.svg)'].join('\n'));

    const result = await syncManifestPages(dir);

    expect(result).toEqual({ pagesChanged: ['demo-01'], captionsChanged: [] });
    const pages = Object.fromEntries((await readManifest(dir)).diagrams.map((d) => [d.id, d.pages]));
    expect(pages).toEqual({ 'demo-01': ['wiki/a.md', 'wiki/b.md'], 'demo-02': [], 'demo-03': ['wiki/b.md'] });

    expect(await syncManifestPages(dir)).toEqual({ pagesChanged: [], captionsChanged: [] });
  });

  it('reads and rewrites captions on a CRLF page, keeping its line endings', async () => {
    await writeManifest(dir, {
      version: 1,
      diagrams: [entry('demo-01', { source_version: 'v2', pages: ['wiki/page.md'] })],
    });
    await write('wiki/page.md', ['# Page', '![one](assets/diagrams/demo/demo-01.svg)', caption('v1'), ''].join('\r\n'));

    const [found] = await findEmbeddings(dir);
    expect(found).toMatchObject({ caption: caption('v1'), captionVersion: 'v1', captionLine: 3 });

    expect(await syncManifestPages(dir)).toEqual({ pagesChanged: [], captionsChanged: ['demo-01'] });
    expect(await readFile(join(dir, 'wiki/page.md'), 'utf8')).toBe(
      ['# Page', '![one](assets/diagrams/demo/demo-01.svg)', caption('v2'), ''].join('\r\n'),
    );
  });

  it('syncManifestPages rewrites only the version token of a caption whose entry moved to a new version', async () => {
    await writeManifest(dir, {
      version: 1,
      diagrams: [entry('demo-01', { source_version: 'v2', pages: ['wiki/page.md'] }), entry('demo-02', { pages: ['wiki/page.md'] })],
    });
    const before = [
      '# Page',
      '',
      '![one](assets/diagrams/demo/demo-01.svg)',
      '*Figure: Note: a version, version 3 differs. Source: [Demo](https://example.com/demo), version v1.*',
      '',
      '![two](assets/diagrams/demo/demo-02.svg)',
      caption('v1'),
      '',
    ];
    await write('wiki/page.md', before.join('\n'));

    const result = await syncManifestPages(dir);

    expect(result).toEqual({ pagesChanged: [], captionsChanged: ['demo-01'] });
    const after = before.slice();
    after[3] = '*Figure: Note: a version, version 3 differs. Source: [Demo](https://example.com/demo), version v2.*';
    expect(await readFile(join(dir, 'wiki/page.md'), 'utf8')).toBe(after.join('\n'));
  });
});
