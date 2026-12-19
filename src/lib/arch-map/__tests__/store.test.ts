import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listArchMaps, loadArchMap, MAX_ARCH_MAP_BYTES, readArchMapFile } from '../store.js';

const CTX = { repoKeys: ['overdeck'] };

let home: string;

function writeMap(name: string, body: unknown): string {
  const dir = join(home, '.pan', 'maps');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.map.json`);
  writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  return file;
}

function map(name: string, boxCount: number): unknown {
  return {
    version: 1,
    name,
    title: `Map ${name}`,
    boxes: Array.from({ length: boxCount }, (_, i) => ({ id: `b${i}`, label: `Box ${i}`, paths: [{ globs: [`src/b${i}/**`] }] })),
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6658-store-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('listArchMaps', () => {
  it('lists nothing when .pan/maps does not exist', async () => {
    expect(await listArchMaps(home, CTX)).toEqual([]);
  });

  it('lists maps sorted by name with box counts', async () => {
    writeMap('zeta', map('zeta', 1));
    writeMap('alpha', map('alpha', 3));
    writeFileSync(join(home, '.pan', 'maps', 'notes.md'), 'ignored');
    const summaries = await listArchMaps(home, CTX);
    expect(summaries.map((s) => [s.name, s.boxes, s.title])).toEqual([
      ['alpha', 3, 'Map alpha'],
      ['zeta', 1, 'Map zeta'],
    ]);
    expect(summaries[0].errors).toEqual([]);
  });

  it('lists an invalid map with its errors', async () => {
    writeMap('broken', '{ not json');
    const [summary] = await listArchMaps(home, CTX);
    expect(summary).toMatchObject({ name: 'broken', title: null, boxes: 0 });
    expect(summary.errors).toEqual([expect.stringMatching(/^invalid JSON: /)]);
  });
});

describe('loadArchMap', () => {
  it('picks architecture when it exists', async () => {
    writeMap('architecture', map('architecture', 1));
    writeMap('other', map('other', 1));
    const result = await loadArchMap(home, null, CTX);
    expect(result.ok && result.map.name).toBe('architecture');
  });

  it('picks the only map when there is one', async () => {
    writeMap('services', map('services', 2));
    const result = await loadArchMap(home, null, CTX);
    expect(result.ok && result.map.name).toBe('services');
  });

  it('names every map when there are several and none is architecture', async () => {
    writeMap('one', map('one', 1));
    writeMap('two', map('two', 1));
    const result = await loadArchMap(home, null, CTX);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toContain('one');
    expect(result.errors[0]).toContain('two');
  });

  it('loads a map by name', async () => {
    const file = writeMap('services', map('services', 2));
    const result = await loadArchMap(home, 'services', CTX);
    expect(result).toMatchObject({ ok: true, file });
  });

  it('refuses a name that is not a map name before touching the filesystem', async () => {
    const result = await loadArchMap(join(home, 'does-not-exist'), '../x', CTX);
    expect(result).toEqual({ ok: false, errors: [expect.stringContaining('map name "../x" must match')] });
  });
});

describe('readArchMapFile', () => {
  it('rejects a file over 1 MiB before reading it', async () => {
    const file = writeMap('huge', ' '.repeat(MAX_ARCH_MAP_BYTES + 1));
    const result = await readArchMapFile(file, CTX);
    expect(result).toEqual({ ok: false, errors: [expect.stringContaining('at most 1048576 bytes')] });
  });

  it('reports a missing file', async () => {
    const result = await readArchMapFile(join(home, 'nope.map.json'), CTX);
    expect(result.ok).toBe(false);
  });
});
