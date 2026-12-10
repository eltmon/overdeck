import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { initWiki } from '../../init.js';
import { extractArtifact } from '../extract.js';
import { hashContent, readManifest, writeManifest } from '../manifest.js';
import { snapshotArtifact } from '../snapshot.js';
import type { DiagramEntry } from '../types.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wiki-extract-'));
  await initWiki(dir, { today: '2026-12-01' });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const SLUG = 'demo1234abcd';
const PREFIX = 'demo1234';

function svg(title: string, fill: string): string {
  return `<h2>${title}</h2><svg width="200" height="100"><rect width="50" height="50" fill="${fill}"/></svg>`;
}

const CHART =
  '<figure role="img" aria-label="Split"><div>Row A</div><div class="track"><i class="seg" style="width: 40%"></i><i class="seg" style="width: 60%"></i></div></figure>';
const MERMAID = '<h2>Flow</h2><pre class="mermaid">graph TD\n  A --> B</pre>';

function page(parts: string[]): string {
  return `<!doctype html><html><head><style>:root { --accent: #ff0000; }</style></head><body>${parts.join('\n')}</body></html>`;
}

const V1 = page([svg('First', 'var(--accent)'), svg('Second', '#00ff00'), CHART, MERMAID]);

async function snap(version: string, html: string, kind: 'html' | 'markdown' = 'html'): Promise<void> {
  await snapshotArtifact(dir, {
    slug: SLUG,
    version,
    title: 'Demo artifact',
    url: 'https://example.com/demo',
    updated_at: `2026-12-0${version.slice(1)}T10:00:00Z`,
    kind,
    fetched_by: 'file',
    content: Buffer.from(html, 'utf8'),
  });
}

async function mtimes(): Promise<Record<string, number>> {
  const folder = join(dir, 'wiki/assets/diagrams', SLUG);
  const out: Record<string, number> = {};
  for (const name of await readdir(folder)) out[name] = (await stat(join(folder, name))).mtimeMs;
  return out;
}

async function entries(): Promise<Record<string, DiagramEntry>> {
  return Object.fromEntries((await readManifest(dir)).diagrams.map((d) => [d.id, d]));
}

async function snapshotBytes(version: string): Promise<string[]> {
  const folder = join(dir, `raw/artifacts/${SLUG}@${version}`);
  const names = (await readdir(folder)).sort();
  return Promise.all(names.map(async (n) => `${n}:${hashContent(await readFile(join(folder, n)))}`));
}

/** Wait until the clock moves, so a rewrite would change mtimeMs. */
async function tick(): Promise<void> {
  const start = Date.now();
  while (Date.now() === start) await new Promise((r) => setImmediate(r));
}

describe('extractArtifact', () => {
  it('writes four diagram files and four manifest entries in document order', async () => {
    await snap('v1', V1);
    const result = await extractArtifact(dir, { slug: SLUG, version: 'v1' });

    const ids = [`${PREFIX}-01`, `${PREFIX}-02`, `${PREFIX}-03`, `${PREFIX}-04`];
    expect(result).toEqual({ written: ids, unchanged: [], superseded: [], needsReview: ids, unsupported: [] });
    const manifest = await readManifest(dir);
    expect(manifest.diagrams.map((d) => [d.id, d.method, d.title])).toEqual([
      [ids[0], 'copied', 'First'],
      [ids[1], 'copied', 'Second'],
      [ids[2], 'rebuilt', 'Split'],
      [ids[3], 'source', 'Flow'],
    ]);
    const first = manifest.diagrams[0];
    expect(first).toMatchObject({
      file: `diagrams/${SLUG}/${ids[0]}.svg`,
      source_slug: SLUG,
      source_version: 'v1',
      source_title: 'Demo artifact',
      source_url: 'https://example.com/demo',
      source_date: '2026-12-01',
      pages: [],
      status: 'current',
      alt: '',
      needs_review: true,
    });
    const firstSvg = await readFile(join(dir, 'wiki/assets', first.file), 'utf8');
    expect(firstSvg).toContain('fill="#ff0000"');
    expect(first.content_hash).toBe(hashContent(firstSvg));
    expect(await readFile(join(dir, `wiki/assets/diagrams/${SLUG}/${ids[3]}.mmd`), 'utf8')).toBe('graph TD\n  A --> B\n');
  });

  it('a rebuilt chart has a data file', async () => {
    await snap('v1', V1);
    await extractArtifact(dir, { slug: SLUG, version: 'v1' });
    const chart = (await entries())[`${PREFIX}-03`];
    expect(chart.data).toBe(`diagrams/${SLUG}/${PREFIX}-03.json`);
    const data = JSON.parse(await readFile(join(dir, 'wiki/assets', chart.data as string), 'utf8'));
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0].segments.map((s: { value: number }) => s.value)).toEqual([40, 60]);
  });

  it('a second run on the same snapshot writes nothing and reports all unchanged', async () => {
    await snap('v1', V1);
    await extractArtifact(dir, { slug: SLUG, version: 'v1' });
    const before = await mtimes();
    const manifestBefore = await readFile(join(dir, 'wiki/assets/diagrams.yaml'), 'utf8');
    await tick();

    const again = await extractArtifact(dir, { slug: SLUG, version: 'v1' });

    expect(again.written).toEqual([]);
    expect(again.needsReview).toEqual([]);
    expect(again.unchanged).toEqual([`${PREFIX}-01`, `${PREFIX}-02`, `${PREFIX}-03`, `${PREFIX}-04`]);
    expect(await mtimes()).toEqual(before);
    expect(await readFile(join(dir, 'wiki/assets/diagrams.yaml'), 'utf8')).toBe(manifestBefore);
  });

  it('a newer version with one changed svg rewrites only that file and flags it for review', async () => {
    await snap('v1', V1);
    await extractArtifact(dir, { slug: SLUG, version: 'v1' });
    const manifest = await readManifest(dir);
    for (const d of manifest.diagrams) {
      d.needs_review = false;
      d.alt = `alt ${d.id}`;
      d.pages = ['wiki/page.md'];
    }
    await writeManifest(dir, manifest);
    const before = await mtimes();
    await tick();

    await snap('v2', page([svg('First', 'var(--accent)'), svg('Second', '#0000ff'), CHART, MERMAID]));
    const result = await extractArtifact(dir, { slug: SLUG, version: 'v2' });

    expect(result.written).toEqual([`${PREFIX}-02`]);
    expect(result.needsReview).toEqual([`${PREFIX}-02`]);
    expect(result.unchanged).toEqual([`${PREFIX}-01`, `${PREFIX}-03`, `${PREFIX}-04`]);
    const after = await mtimes();
    for (const name of Object.keys(before)) {
      if (name === `${PREFIX}-02.svg`) expect(after[name]).not.toBe(before[name]);
      else expect(after[name]).toBe(before[name]);
    }
    const now = await entries();
    expect(Object.values(now).filter((e) => e.needs_review).map((e) => e.id)).toEqual([`${PREFIX}-02`]);
    for (const e of Object.values(now)) {
      expect(e.source_version).toBe('v2');
      expect(e.source_date).toBe('2026-12-02');
    }
    expect(await readFile(join(dir, 'wiki/assets', now[`${PREFIX}-02`].file), 'utf8')).toContain('#0000ff');
  });

  it('a changed svg whose title is unchanged keeps its id, pages and alt', async () => {
    await snap('v1', V1);
    await extractArtifact(dir, { slug: SLUG, version: 'v1' });
    const manifest = await readManifest(dir);
    for (const d of manifest.diagrams) {
      d.alt = `alt ${d.id}`;
      d.pages = ['wiki/page.md'];
    }
    await writeManifest(dir, manifest);

    // The first svg changes and moves after the second: matched by title, not by order.
    await snap('v2', page([svg('Second', '#00ff00'), svg('First', '#123456'), CHART, MERMAID]));
    await extractArtifact(dir, { slug: SLUG, version: 'v2' });

    const first = (await entries())[`${PREFIX}-01`];
    expect(first).toMatchObject({ title: 'First', alt: `alt ${PREFIX}-01`, pages: ['wiki/page.md'], needs_review: true });
    expect(await readFile(join(dir, 'wiki/assets', first.file), 'utf8')).toContain('#123456');
  });

  it('a diagram missing from the newer version becomes superseded and its file stays', async () => {
    await snap('v1', V1);
    await extractArtifact(dir, { slug: SLUG, version: 'v1' });

    await snap('v2', page([svg('First', 'var(--accent)'), CHART, MERMAID]));
    const result = await extractArtifact(dir, { slug: SLUG, version: 'v2' });

    expect(result.superseded).toEqual([`${PREFIX}-02`]);
    const second = (await entries())[`${PREFIX}-02`];
    expect(second.status).toBe('superseded');
    expect(second.source_version).toBe('v1');
    await expect(stat(join(dir, 'wiki/assets', second.file))).resolves.toBeTruthy();
  });

  it('a newer version with an svg inserted before the others keeps every old id, writes one new file with the next free index and reports the rest unchanged', async () => {
    await snap('v1', V1);
    await extractArtifact(dir, { slug: SLUG, version: 'v1' });

    await snap('v2', page([svg('Inserted', '#abcdef'), svg('First', 'var(--accent)'), svg('Second', '#00ff00'), CHART, MERMAID]));
    const result = await extractArtifact(dir, { slug: SLUG, version: 'v2' });

    expect(result.written).toEqual([`${PREFIX}-05`]);
    expect(result.unchanged).toEqual([`${PREFIX}-01`, `${PREFIX}-02`, `${PREFIX}-03`, `${PREFIX}-04`]);
    expect(result.superseded).toEqual([]);
    const now = await entries();
    expect(now[`${PREFIX}-05`]).toMatchObject({ title: 'Inserted', needs_review: true, source_version: 'v2' });
    expect(now[`${PREFIX}-01`].title).toBe('First');
  });

  describe('untitled diagrams keep their ids when one is inserted before them', () => {
    const bare = (fill: string) => `<svg width="200" height="100"><rect width="50" height="50" fill="${fill}"/></svg>`;
    const card = (heading: string, fill: string) =>
      `<section class="card"><div class="wrap"><div class="body">${bare(fill)}</div></div><div class="foot">${heading}</div></section>`;
    const chart = (a: number) =>
      `<figure role="img"><div class="track"><i class="seg" style="width: ${a}%"></i><i class="seg" style="width: ${100 - a}%"></i></div></figure>`;

    const layouts: [string, (parts: string[]) => string][] = [
      ['bare svgs', (parts) => page(parts.map((fill) => bare(fill)))],
      ['svgs in cards with no heading of their own', (parts) => page([`<header><p>Report</p></header>`, ...parts.map((fill, i) => card(`note ${i}`, fill))])],
      ['untitled charts', (parts) => page(parts.map((a) => chart(Number(a))))],
    ];

    for (const [name, build] of layouts) {
      it(name, async () => {
        const isChart = name === 'untitled charts';
        const v1 = isChart ? ['10', '20'] : ['#ff0000', '#0000ff'];
        const v2 = isChart ? ['30', '10', '20'] : ['#00ff00', '#ff0000', '#0000ff'];
        await snap('v1', build(v1));
        const first = await extractArtifact(dir, { slug: SLUG, version: 'v1' });
        expect(first.written).toEqual([`${PREFIX}-01`, `${PREFIX}-02`]);
        const before = await entries();

        await snap('v2', build(v2));
        const result = await extractArtifact(dir, { slug: SLUG, version: 'v2' });

        expect(result.unchanged).toEqual([`${PREFIX}-01`, `${PREFIX}-02`]);
        expect(result.written).toEqual([`${PREFIX}-03`]);
        expect(result.needsReview).toEqual([`${PREFIX}-03`]);
        expect(result.superseded).toEqual([]);
        const after = await entries();
        for (const id of [`${PREFIX}-01`, `${PREFIX}-02`]) {
          expect(after[id].content_hash).toBe(before[id].content_hash);
          expect(after[id].title).toBe(before[id].title);
        }
      });
    }
  });

  it('a screenshot entry of the same artifact stays current and untouched', async () => {
    await snap('v1', V1);
    await extractArtifact(dir, { slug: SLUG, version: 'v1' });
    const shot: DiagramEntry = {
      id: `${PREFIX}-s01`,
      file: `diagrams/${SLUG}/${PREFIX}-s01.png`,
      title: 'Canvas',
      source_slug: SLUG,
      source_version: 'v1',
      source_title: 'Demo artifact',
      source_url: 'https://example.com/demo',
      source_date: '2026-12-01',
      method: 'screenshot',
      content_hash: 'sha256:00',
      pages: ['wiki/page.md'],
      status: 'current',
      alt: 'A canvas drawing',
      needs_review: false,
    };
    const manifest = await readManifest(dir);
    manifest.diagrams.push(shot);
    await writeManifest(dir, manifest);
    await mkdir(join(dir, 'wiki/assets/diagrams', SLUG), { recursive: true });
    await writeFile(join(dir, 'wiki/assets', shot.file), Buffer.from([1, 2, 3]));

    await snap('v2', page([svg('Inserted', '#abcdef')]));
    const result = await extractArtifact(dir, { slug: SLUG, version: 'v2' });

    // Pass C pairs the one svg with the first old svg entry; the others are superseded.
    expect(result.written).toEqual([`${PREFIX}-01`]);
    expect(result.superseded).toEqual([`${PREFIX}-02`, `${PREFIX}-03`, `${PREFIX}-04`]);
    expect((await entries())[shot.id]).toEqual(shot);
    expect([...(await readFile(join(dir, 'wiki/assets', shot.file)))]).toEqual([1, 2, 3]);
  });

  it('the snapshot folder is byte-identical after extraction', async () => {
    await snap('v1', V1);
    const before = await snapshotBytes('v1');
    await extractArtifact(dir, { slug: SLUG, version: 'v1' });
    await extractArtifact(dir, { slug: SLUG, version: 'v1' });
    expect(await snapshotBytes('v1')).toEqual(before);
  });

  it('a non-HTML snapshot is reported as unsupported', async () => {
    await snap('v1', '# Notes\n', 'markdown');
    const before = await snapshotBytes('v1');
    const result = await extractArtifact(dir, { slug: SLUG, version: 'v1' });
    expect(result).toEqual({
      written: [],
      unchanged: [],
      superseded: [],
      needsReview: [],
      unsupported: [{ kind: 'markdown', reason: 'only HTML snapshots are extracted', hint: `${SLUG}@v1` }],
    });
    expect(await snapshotBytes('v1')).toEqual(before);
    await expect(stat(join(dir, 'wiki/assets/diagrams.yaml'))).rejects.toThrow();
  });

  it('restores a missing file of an unchanged diagram', async () => {
    await snap('v1', V1);
    await extractArtifact(dir, { slug: SLUG, version: 'v1' });
    await rm(join(dir, `wiki/assets/diagrams/${SLUG}/${PREFIX}-01.svg`), { force: true });

    const again = await extractArtifact(dir, { slug: SLUG, version: 'v1' });

    expect(again.written).toEqual([`${PREFIX}-01`]);
    expect(again.needsReview).toEqual([]);
    await expect(stat(join(dir, `wiki/assets/diagrams/${SLUG}/${PREFIX}-01.svg`))).resolves.toBeTruthy();
  });
});
