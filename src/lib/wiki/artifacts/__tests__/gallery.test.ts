import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NAV_BEGIN, NAV_END } from '../../format.js';
import { initWiki } from '../../init.js';
import { GALLERY_BEGIN, GALLERY_END, syncGallery } from '../gallery.js';
import { writeManifest } from '../manifest.js';
import type { DiagramEntry } from '../types.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wiki-gallery-'));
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

const read = (relPath: string) => readFile(join(dir, relPath), 'utf8');

function entry(id: string, extra: Partial<DiagramEntry> = {}): DiagramEntry {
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
    pages: [],
    status: 'current',
    alt: `Alt ${id}`,
    needs_review: false,
    ...extra,
  };
}

async function writeThree(): Promise<void> {
  await write('wiki/topic.md', '# Topic page\n');
  await write('wiki/assets/diagrams/demo/demo-02.mmd', 'graph TD\n  A --> B\n');
  await writeManifest(dir, {
    version: 1,
    diagrams: [
      entry('demo-01', { pages: ['wiki/topic.md'] }),
      entry('demo-02', { method: 'source', file: 'diagrams/demo/demo-02.mmd', alt: '' }),
      entry('demo-03', { status: 'superseded' }),
      entry('aaaa-01', { source_title: 'Another', title: 'First by source' }),
    ],
  });
}

describe('syncGallery', () => {
  it('syncGallery writes one section per current diagram and keeps text outside the markers', async () => {
    await writeThree();

    const result = await syncGallery(dir);

    expect(result).toEqual({ path: 'wiki/diagrams.md', changed: true });
    const text = await read('wiki/diagrams.md');
    expect(text.startsWith('---\ntitle: Diagrams\ntype: Reference\n---\n\n# Diagrams\n\n')).toBe(true);
    const block = text.slice(text.indexOf(GALLERY_BEGIN), text.indexOf(GALLERY_END) + GALLERY_END.length);
    expect(block).toBe(
      [
        GALLERY_BEGIN,
        '',
        '## First by source',
        '',
        '![Alt aaaa-01](assets/diagrams/demo/aaaa-01.svg)',
        '*Figure: First by source. Source: [Another](https://example.com/demo), version v1.*',
        '',
        'Not placed on a page yet.',
        '',
        '## Title demo-01',
        '',
        '![Alt demo-01](assets/diagrams/demo/demo-01.svg)',
        '*Figure: Title demo-01. Source: [Demo](https://example.com/demo), version v1.*',
        '',
        'Used on: [Topic page](topic.md)',
        '',
        '## Title demo-02',
        '',
        '<!-- diagram: demo-02 -->',
        '```mermaid',
        'graph TD',
        '  A --> B',
        '```',
        '*Figure: Title demo-02. Source: [Demo](https://example.com/demo), version v1.*',
        '',
        'Not placed on a page yet.',
        '',
        GALLERY_END,
      ].join('\n'),
    );
    expect(block).not.toContain('demo-03');
  });

  it('keeps hand-written text and a navigation footer outside the markers', async () => {
    await writeThree();
    const footer = `${NAV_BEGIN}\n[Contents](toc.md)\n${NAV_END}\n`;
    await write('wiki/diagrams.md', `# Diagrams\n\nHand-written intro.\n\n${GALLERY_BEGIN}\nold\n${GALLERY_END}\n\nAfterword.\n\n${footer}`);

    await syncGallery(dir);

    const text = await read('wiki/diagrams.md');
    expect(text.startsWith('# Diagrams\n\nHand-written intro.\n\n<!-- GALLERY:BEGIN -->\n')).toBe(true);
    expect(text).not.toContain('\nold\n');
    expect(text.endsWith(`${GALLERY_END}\n\nAfterword.\n\n${footer}`)).toBe(true);
  });

  it('adds the block before a navigation footer when the page has no markers', async () => {
    await writeThree();
    const footer = `${NAV_BEGIN}\n[Contents](toc.md)\n${NAV_END}\n`;
    await write('wiki/diagrams.md', `# Diagrams\n\n${footer}`);

    await syncGallery(dir);

    const text = await read('wiki/diagrams.md');
    expect(text.indexOf(GALLERY_END)).toBeLessThan(text.indexOf(NAV_BEGIN));
    expect(text.endsWith(footer)).toBe(true);
  });

  it('syncGallery is idempotent', async () => {
    await writeThree();
    await syncGallery(dir);
    const first = await read('wiki/diagrams.md');

    expect(await syncGallery(dir)).toEqual({ path: 'wiki/diagrams.md', changed: false });
    expect(await read('wiki/diagrams.md')).toBe(first);
  });

  it('writes diagrams.md at the root when the wiki has no wiki/ folder', async () => {
    await rm(join(dir, 'wiki'), { recursive: true, force: true });
    await writeManifest(dir, { version: 1, diagrams: [entry('demo-01')] });

    const result = await syncGallery(dir);

    expect(result.path).toBe('diagrams.md');
    expect(await read('diagrams.md')).toContain('![Alt demo-01](assets/diagrams/demo/demo-01.svg)');
  });
});
