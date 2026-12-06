/**
 * PAN-5838 WI-5: sprite-machines.json — 0600 atomic writes, a missing or
 * zero-byte file reads empty, a corrupt file throws naming the path and is never
 * rewritten, a no-op change writes nothing, and every read-modify-write holds
 * the cross-process lock.
 */
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Records every lock the store takes, and still takes it for real.
const lockPaths = vi.hoisted(() => [] as string[]);
vi.mock('../../../vault/file-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../vault/file-lock.js')>();
  return {
    ...actual,
    withFileLock: (path: string, fn: () => Promise<unknown>, options?: Parameters<typeof actual.withFileLock>[2]) => {
      lockPaths.push(path);
      return actual.withFileLock(path, fn, options);
    },
  };
});

type Store = typeof import('../machine-store.js');
type SpriteMachineRecord = import('../machine-store.js').SpriteMachineRecord;

let store: Store;
let home: string;
const originalHome = process.env.OVERDECK_HOME;

function record(overrides: Partial<SpriteMachineRecord> = {}): SpriteMachineRecord {
  return {
    id: 'rec-1',
    linkId: 'link-1',
    environmentId: 'env-sprite',
    spriteName: 'overdeck-sprite-1a2b3c4d',
    spriteId: 'sprite-0f9e8d7c',
    org: 'personal',
    url: 'https://overdeck-sprite-1a2b3c4d-abc123.sprites.app',
    label: 'sprite-1a2b3c4d',
    projectKey: 'overdeck',
    createdAt: '2026-12-03T00:00:00.000Z',
    ...overrides,
  };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-5838-sprite-machines-'));
  process.env.OVERDECK_HOME = home;
  vi.resetModules();
  store = await import('../machine-store.js');
});

afterEach(async () => {
  await store._settleSpriteMachineWritesForTests();
  store._resetSpriteMachineStoreForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('Sprite machine store (PAN-5838 WI-5)', () => {
  it('round-trips a record in a 0600 file', async () => {
    await store.upsertSpriteMachine(record());
    const path = join(home, 'sprite-machines.json');
    expect(store.SPRITE_MACHINES_FILENAME).toBe('sprite-machines.json');
    expect(store.spriteMachinesPath()).toBe(path);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await store.listSpriteMachines()).toEqual([record()]);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ v: 1, machines: [record()] });
  });

  it('reads a zero-byte file (a crash mid-write) as empty', async () => {
    await writeFile(join(home, 'sprite-machines.json'), '', 'utf8');
    expect(await store.listSpriteMachines()).toEqual([]);
    expect(store.countSpriteMachines()).toBe(0);
  });

  it('reads a missing file as empty', async () => {
    expect(await store.listSpriteMachines()).toEqual([]);
    expect(store.countSpriteMachines()).toBe(0);
  });

  it('throws naming the path on a corrupt file and leaves it unchanged', async () => {
    const path = join(home, 'sprite-machines.json');
    await writeFile(path, '{"v":1,"machines":[{"id":', 'utf8');
    await expect(store.listSpriteMachines()).rejects.toThrow(path);
    expect(() => store.countSpriteMachines()).toThrow(path);
    await expect(store.upsertSpriteMachine(record())).rejects.toThrow(path);
    await writeFile(path, '{"v":2,"machines":[]}', 'utf8');
    expect(() => store.countSpriteMachines()).toThrow(`Sprite machine store ${path} has an unexpected shape`);
    await expect(store.listSpriteMachines()).rejects.toThrow(path);
    expect(await readFile(path, 'utf8')).toBe('{"v":2,"machines":[]}');
  });

  it('removes nothing and writes nothing for an unknown id', async () => {
    expect(await store.removeSpriteMachine('missing')).toBeNull();
    expect(await store.updateSpriteMachine('missing', { projectKey: null })).toBeNull();
    await expect(stat(join(home, 'sprite-machines.json'))).rejects.toMatchObject({ code: 'ENOENT' });

    await store.upsertSpriteMachine(record());
    const path = join(home, 'sprite-machines.json');
    const before = await readFile(path, 'utf8');
    const mtime = (await stat(path)).mtimeMs;
    expect(await store.removeSpriteMachine('missing')).toBeNull();
    expect(await store.updateSpriteMachine('missing', { projectKey: null })).toBeNull();
    expect(await readFile(path, 'utf8')).toBe(before);
    expect((await stat(path)).mtimeMs).toBe(mtime);
  });

  it('replaces by id, patches, looks up by link id, counts synchronously and removes', async () => {
    await store.upsertSpriteMachine(record({ linkId: null }));
    expect(await store.getSpriteMachineByLinkId('link-1')).toBeNull();
    expect(await store.getSpriteMachineByLinkId('')).toBeNull();
    await store.upsertSpriteMachine(record());
    await store.upsertSpriteMachine(record({ id: 'rec-2', linkId: 'link-2', spriteName: 'overdeck-sprite-2', label: 'sprite-2' }));
    expect(store.countSpriteMachines()).toBe(2);
    expect(await store.getSpriteMachineByLinkId('link-2')).toMatchObject({ id: 'rec-2' });

    expect(await store.updateSpriteMachine('rec-1', { environmentId: 'env-2', projectKey: null })).toEqual(
      record({ environmentId: 'env-2', projectKey: null }),
    );
    await expect(store.updateSpriteMachine('rec-1', { url: '' })).rejects.toThrow('unexpected shape');
    await expect(store.upsertSpriteMachine({ ...record(), org: '' })).rejects.toThrow('unexpected shape');

    expect(await store.removeSpriteMachine('rec-2')).toMatchObject({ id: 'rec-2' });
    expect(await store.listSpriteMachines()).toEqual([record({ environmentId: 'env-2', projectKey: null })]);
    expect(store.countSpriteMachines()).toBe(1);
  });

  it('keeps every record when upserts run concurrently', async () => {
    await Promise.all(['a', 'b'].map((id) => store.upsertSpriteMachine(record({ id, spriteName: `overdeck-sprite-${id}`, label: `sprite-${id}` }))));
    expect((await store.listSpriteMachines()).map((entry) => entry.id).sort()).toEqual(['a', 'b']);
  });

  it('runs every read-modify-write under sprite-machines.json.lock and leaves no lock behind', async () => {
    lockPaths.length = 0;
    await store.upsertSpriteMachine(record());
    await store.updateSpriteMachine('rec-1', { projectKey: null });
    await store.removeSpriteMachine('rec-1');
    expect(lockPaths).toEqual(Array(3).fill(join(home, 'sprite-machines.json.lock')));
    await expect(stat(join(home, 'sprite-machines.json.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
