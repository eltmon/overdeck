import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { parseArtifactRef, readSnapshot, snapshotArtifact, snapshotDir } from '../snapshot.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wiki-snapshot-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const NOW = new Date('2026-12-10T12:00:00.000Z');

function input(content: string, extra: Partial<{ slug: string; version: string }> = {}) {
  return {
    slug: 'demo',
    version: 'v1',
    title: 'Demo',
    url: 'https://example.com/demo',
    updated_at: '2026-12-01T00:00:00Z',
    kind: 'html' as const,
    fetched_by: 'file' as const,
    content: Buffer.from(content, 'utf8'),
    now: NOW,
    ...extra,
  };
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

describe('snapshotArtifact', () => {
  it('snapshot writes content and meta', async () => {
    const result = await snapshotArtifact(dir, input('<p>one</p>'));
    expect(result).toEqual({ dir: 'raw/artifacts/demo@v1', created: true });

    expect(await readFile(join(dir, 'raw/artifacts/demo@v1/content.html'), 'utf8')).toBe('<p>one</p>');
    const meta = parseYaml(await readFile(join(dir, 'raw/artifacts/demo@v1/meta.yaml'), 'utf8'));
    expect(meta).toEqual({
      slug: 'demo',
      version: 'v1',
      title: 'Demo',
      url: 'https://example.com/demo',
      updated_at: '2026-12-01T00:00:00Z',
      kind: 'html',
      fetched_at: '2026-12-10T12:00:00.000Z',
      fetched_by: 'file',
    });

    const read = await readSnapshot(dir, { slug: 'demo', version: 'v1' });
    expect(read.contentFile).toBe('raw/artifacts/demo@v1/content.html');
    expect(read.content.toString('utf8')).toBe('<p>one</p>');
    expect(read.meta).toEqual(meta);
  });

  it('names the content file by kind', async () => {
    await snapshotArtifact(dir, { ...input('# Doc'), kind: 'markdown' });
    expect(await readdir(join(dir, 'raw/artifacts/demo@v1'))).toEqual(['content.md', 'meta.yaml']);
  });

  it('a second identical snapshot reports created false and changes no byte', async () => {
    await snapshotArtifact(dir, input('<p>one</p>'));
    const contentBefore = await readFile(join(dir, 'raw/artifacts/demo@v1/content.html'));
    const metaBefore = await readFile(join(dir, 'raw/artifacts/demo@v1/meta.yaml'));

    const again = await snapshotArtifact(dir, { ...input('<p>one</p>'), now: new Date('2026-12-11T00:00:00Z') });

    expect(again).toEqual({ dir: 'raw/artifacts/demo@v1', created: false });
    expect((await readFile(join(dir, 'raw/artifacts/demo@v1/content.html'))).equals(contentBefore)).toBe(true);
    expect((await readFile(join(dir, 'raw/artifacts/demo@v1/meta.yaml'))).equals(metaBefore)).toBe(true);
  });

  it('a second snapshot with different content throws and changes no byte', async () => {
    await snapshotArtifact(dir, input('<p>one</p>'));
    const contentBefore = await readFile(join(dir, 'raw/artifacts/demo@v1/content.html'));
    const metaBefore = await readFile(join(dir, 'raw/artifacts/demo@v1/meta.yaml'));

    await expect(snapshotArtifact(dir, input('<p>two</p>'))).rejects.toThrow(
      'Snapshot demo@v1 already exists with different content; snapshots are immutable',
    );
    expect((await readFile(join(dir, 'raw/artifacts/demo@v1/content.html'))).equals(contentBefore)).toBe(true);
    expect((await readFile(join(dir, 'raw/artifacts/demo@v1/meta.yaml'))).equals(metaBefore)).toBe(true);
  });

  it('rejects content that holds an untrusted-document wrapper and creates no folder', async () => {
    const wrapped = '<untrusted-document-x1>\n<p>one</p>\n</untrusted-document-x1>';
    await expect(snapshotArtifact(dir, input(wrapped))).rejects.toThrow(
      'Content still holds the tool wrapper <untrusted-document-…>; write only the document inside it',
    );
    expect(await exists(join(dir, 'raw/artifacts/demo@v1'))).toBe(false);
  });

  it('rejects a slug with a path separator', async () => {
    await expect(snapshotArtifact(dir, input('<p/>', { slug: '../demo' }))).rejects.toThrow(
      'Invalid artifact slug or version',
    );
    await expect(snapshotArtifact(dir, input('<p/>', { slug: 'a/b' }))).rejects.toThrow(
      'Invalid artifact slug or version',
    );
    await expect(snapshotArtifact(dir, input('<p/>', { version: '..' }))).rejects.toThrow(
      'Invalid artifact slug or version',
    );
    expect(await exists(join(dir, 'raw'))).toBe(false);
  });
});

describe('parseArtifactRef', () => {
  it('parseArtifactRef splits at the last @', () => {
    expect(parseArtifactRef('abc@v2')).toEqual({ slug: 'abc', version: 'v2' });
    expect(parseArtifactRef('a@b@v3')).toBeNull();
    expect(parseArtifactRef('abc-1.x@ver_9')).toEqual({ slug: 'abc-1.x', version: 'ver_9' });
    expect(parseArtifactRef('abc')).toBeNull();
    expect(parseArtifactRef('@v1')).toBeNull();
    expect(parseArtifactRef('abc@')).toBeNull();
    expect(parseArtifactRef('a/b@v1')).toBeNull();
  });

  it('snapshotDir names the folder', () => {
    expect(snapshotDir({ slug: 'abc', version: 'v2' })).toBe('raw/artifacts/abc@v2');
  });
});

describe('snapshotArtifact writes atomically', () => {
  it('leaves no temporary folder behind and nothing but the snapshot', async () => {
    await snapshotArtifact(dir, input('<p>one</p>'));
    expect(await readdir(join(dir, 'raw/artifacts'))).toEqual(['demo@v1']);
  });

  it('a failed write leaves no snapshot folder, so a retry succeeds', async () => {
    // A kind with no content file name makes the first write fail inside the temporary folder.
    await expect(snapshotArtifact(dir, { ...input('<p>one</p>'), kind: 'bogus' as 'html' })).rejects.toThrow();
    expect(await readdir(join(dir, 'raw/artifacts'))).toEqual([]);

    await expect(snapshotArtifact(dir, input('<p>one</p>'))).resolves.toEqual({ dir: 'raw/artifacts/demo@v1', created: true });
  });
});
