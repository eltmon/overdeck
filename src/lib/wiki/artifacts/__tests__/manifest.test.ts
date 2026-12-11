import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { assetsDir, galleryPath, hashContent, readManifest, writeManifest } from '../manifest.js';
import type { DiagramEntry } from '../types.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wiki-manifest-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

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
    content_hash: 'sha256:abc',
    pages: [],
    status: 'current',
    alt: '',
    needs_review: true,
    ...extra,
  };
}

describe('manifest', () => {
  it('writeManifest sorts by id and round-trips through readManifest', async () => {
    await mkdir(join(dir, 'wiki'));
    const charted = entry('demo-02', { method: 'rebuilt', data: 'diagrams/demo/demo-02.json', pages: ['wiki/a.md'] });
    await writeManifest(dir, { version: 1, diagrams: [entry('demo-03'), charted, entry('demo-01')] });

    const text = await readFile(join(dir, 'wiki/assets/diagrams.yaml'), 'utf8');
    expect(text.startsWith('version: 1\n')).toBe(true);

    const manifest = await readManifest(dir);
    expect(manifest.version).toBe(1);
    expect(manifest.diagrams.map((d) => d.id)).toEqual(['demo-01', 'demo-02', 'demo-03']);
    expect(manifest.diagrams[1]).toEqual(charted);
    expect(Object.keys(manifest.diagrams[1])).toEqual([
      'id',
      'file',
      'data',
      'title',
      'source_slug',
      'source_version',
      'source_title',
      'source_url',
      'source_date',
      'method',
      'content_hash',
      'pages',
      'status',
      'alt',
      'needs_review',
    ]);
    expect('data' in manifest.diagrams[0]).toBe(false);
    expect(Object.keys(manifest.diagrams[0])).not.toContain('data');
  });

  it('readManifest returns an empty manifest when the file is absent', async () => {
    expect(await readManifest(dir)).toEqual({ version: 1, diagrams: [] });
  });

  it('readManifest rejects an unsupported version', async () => {
    await mkdir(join(dir, 'assets'), { recursive: true });
    await writeFile(join(dir, 'assets/diagrams.yaml'), 'version: 2\ndiagrams: []\n', 'utf8');
    await expect(readManifest(dir)).rejects.toThrow('Unsupported diagrams.yaml version');
  });

  it('assetsDir prefers wiki/assets when wiki/ exists', async () => {
    expect(await assetsDir(dir)).toBe('assets');
    expect(await galleryPath(dir)).toBe('diagrams.md');
    await mkdir(join(dir, 'wiki'));
    expect(await assetsDir(dir)).toBe('wiki/assets');
    expect(await galleryPath(dir)).toBe('wiki/diagrams.md');
  });

  it('hashContent is stable', () => {
    const fromString = hashContent('<svg/>\n');
    expect(fromString).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(hashContent(Buffer.from('<svg/>\n', 'utf8'))).toBe(fromString);
    expect(hashContent('<svg/>\n')).toBe(fromString);
    expect(hashContent('<svg />\n')).not.toBe(fromString);
  });
});
