// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser-passwords/browser-password-store.test.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046 (PRD WI-4): Orca's cases on the async store, sealed by os-seal with an in-memory key
// (NFR-5: no real key store), plus concurrency, edit, delete all and the registry. Password-like
// strings are built at runtime.
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createOsSeal, type OsSeal } from '../os-seal.js';
import { BrowserPasswordStore, siteToBrowserPasswordOrigin } from '../vault-store.js';
import { createPasswordVaults, vaultFilePath } from '../vaults.js';

const pw = (name: string) => [name, 'pw'].join('-');

async function readySeal(fill = 7): Promise<OsSeal> {
  const seal = createOsSeal({
    platform: 'linux',
    passwordsDir: '/unused',
    homeTag: 't',
    machine: 'box-7',
    keyProvider: () => Buffer.alloc(32, fill),
  });
  await seal.availability();
  return seal;
}

describe('BrowserPasswordStore', () => {
  let dir: string;
  let filePath: string;
  let clock: number;
  let seal: OsSeal;
  const newStore = (withSeal: OsSeal = seal): BrowserPasswordStore =>
    new BrowserPasswordStore({ filePath, seal: withSeal, machine: 'box-7', now: () => clock });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6046-vault-'));
    filePath = join(dir, 'passwords', 'default.vault.json');
    clock = 1000;
    seal = await readySeal();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('round-trips entries and passwords through a fresh instance, sealed on disk', async () => {
    const added = await newStore().add({
      origin: 'https://Example.com/login?next=1',
      username: 'alice@example.com',
      password: pw('hunter'),
    });
    expect(added.ok && added.value.created).toBe(true);
    expect((await newStore().addNever('http://never.test/path')).ok).toBe(true);

    const onDisk = await readFile(filePath, 'utf8');
    expect(onDisk).not.toContain('alice');
    expect(onDisk).not.toContain('example.com');
    expect(onDisk).not.toContain(pw('hunter'));
    expect(JSON.parse(onDisk)).toMatchObject({ version: 1, format: 'overdeck-browser-passwords-v1' });
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'passwords'))).mode & 0o777).toBe(0o700);

    const reopened = newStore();
    const list = await reopened.list();
    expect(list).toEqual({
      ok: true,
      value: {
        entries: [
          {
            id: expect.any(String),
            origin: 'https://example.com',
            username: 'alice@example.com',
            createdAt: 1000,
            updatedAt: 1000,
            lastUsedAt: null,
          },
        ],
        neverOrigins: ['http://never.test'],
      },
    });
    const id = list.ok ? list.value.entries[0]!.id : '';
    expect(await reopened.getPassword(id)).toEqual({ ok: true, value: pw('hunter') });
    expect(await reopened.isNever('http://never.test/other')).toEqual({ ok: true, value: true });
    expect(await reopened.isNever('https://never.test')).toEqual({ ok: true, value: false });
    expect((await reopened.removeNever('http://never.test')).ok).toBe(true);
    expect((await newStore().list()).ok && (await newStore().list())).toMatchObject({ value: { neverOrigins: [] } });
  });

  it('never overwrites a vault it cannot unseal', async () => {
    await newStore().add({ origin: 'https://a.test', username: 'u', password: pw('p') });
    const before = await readFile(filePath, 'utf8');
    // Another key: the same file no longer unseals.
    const store = newStore(await readySeal(9));
    expect(await store.availability()).toMatchObject({ available: false, reason: 'keyLost' });
    expect((await store.add({ origin: 'https://b.test', username: 'u', password: pw('p') })).ok).toBe(false);
    expect((await store.addNever('https://b.test')).ok).toBe(false);
    expect(await readFile(filePath, 'utf8')).toBe(before);
  });

  it('answers unreadable for a file that is not valid JSON and never overwrites it', async () => {
    await newStore().add({ origin: 'https://a.test', username: 'u', password: pw('p') });
    const corrupt = '{"version":1,"format":"overdeck-browser-passwords-v1","index":';
    await writeFile(filePath, corrupt);
    const store = newStore();
    expect(await store.list()).toEqual({ ok: false, reason: 'unavailable', cause: 'unreadable' });
    expect((await store.add({ origin: 'https://a.test', username: 'u', password: pw('p') })).ok).toBe(false);
    expect(await readFile(filePath, 'utf8')).toBe(corrupt);
  });

  it('never overwrites a vault it is denied reading', async () => {
    await newStore().add({ origin: 'https://a.test', username: 'u', password: pw('p') });
    const before = await readFile(filePath, 'utf8');
    await chmod(filePath, 0o000);
    try {
      // root (and Windows) can still read a mode-000 file; then there is no denial to observe.
      const denied = await readFile(filePath).then(
        () => false,
        () => true,
      );
      const store = newStore();
      if (denied) {
        expect(await store.list()).toEqual({ ok: false, reason: 'unavailable', cause: 'unreadable' });
        expect((await store.add({ origin: 'https://b.test', username: 'u', password: pw('p') })).ok).toBe(false);
      } else {
        expect((await store.list()).ok).toBe(true);
      }
    } finally {
      await chmod(filePath, 0o600);
    }
    expect(await readFile(filePath, 'utf8')).toBe(before);
  });

  it('refuses a password copied under another entry in the file', async () => {
    const store = newStore();
    const bank = await store.add({ origin: 'https://bank.test', username: 'u', password: pw('bank') });
    const evil = await store.add({ origin: 'https://evil.test', username: 'u', password: pw('evil') });
    const bankId = bank.ok ? bank.value.entry.id : '';
    const evilId = evil.ok ? evil.value.entry.id : '';
    const file = JSON.parse(await readFile(filePath, 'utf8'));
    file.passwords[evilId] = file.passwords[bankId];
    await writeFile(filePath, JSON.stringify(file));

    const reopened = newStore();
    expect(await reopened.getPassword(evilId)).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(await reopened.getPassword(bankId)).toEqual({ ok: true, value: pw('bank') });
  });

  it('keeps both entries when two adds run at once', async () => {
    const store = newStore();
    const [first, second] = await Promise.all([
      store.add({ origin: 'https://a.test', username: 'one', password: pw('1') }),
      store.add({ origin: 'https://a.test', username: 'two', password: pw('2') }),
    ]);
    expect(first.ok && second.ok).toBe(true);
    const reopened = await newStore().list();
    expect(reopened.ok && reopened.value.entries.map((entry) => entry.username).sort()).toEqual(['one', 'two']);
  });

  it('updates a known username from the save prompt, and refuses it from Settings', async () => {
    const store = newStore();
    await store.add({ origin: 'https://a.test', username: 'u', password: pw('old') });
    const updated = await store.add({ origin: 'https://a.test', username: 'u', password: pw('new') });
    expect(updated.ok && updated.value.created).toBe(false);
    expect(
      await store.add({ origin: 'https://a.test', username: 'u', password: pw('x') }, { replaceExisting: false }),
    ).toEqual({
      ok: false,
      reason: 'duplicate',
    });
    const list = await store.list();
    const id = list.ok ? list.value.entries[0]!.id : '';
    expect(await store.getPassword(id)).toEqual({ ok: true, value: pw('new') });
  });

  it('saves a note, edits the site and keeps the password and note under the new origin', async () => {
    const store = newStore();
    const added = await store.add({ origin: 'https://a.test', username: 'u', password: pw('p'), note: 'remember me' });
    const id = added.ok ? added.value.entry.id : '';
    expect(await store.getNote(id)).toEqual({ ok: true, value: 'remember me' });
    clock = 2000;
    const edited = await store.edit(id, { site: 'b.test', username: 'v' });
    expect(edited).toMatchObject({ ok: true, value: { origin: 'https://b.test', username: 'v', updatedAt: 2000 } });
    const reopened = newStore();
    expect(await reopened.getPassword(id)).toEqual({ ok: true, value: pw('p') });
    expect(await reopened.getNote(id)).toEqual({ ok: true, value: 'remember me' });
    expect(await reopened.edit(id, { note: '' })).toMatchObject({ ok: true });
    expect(await newStore().getNote(id)).toEqual({ ok: true, value: '' });
  });

  it('refuses an edit onto another saved username and an invalid site', async () => {
    const store = newStore();
    await store.add({ origin: 'https://a.test', username: 'u', password: pw('p') });
    const other = await store.add({ origin: 'https://a.test', username: 'w', password: pw('q') });
    const id = other.ok ? other.value.entry.id : '';
    expect(await store.edit(id, { username: 'u' })).toEqual({ ok: false, reason: 'duplicate' });
    expect(await store.edit(id, { site: 'ftp://a.test' })).toEqual({ ok: false, reason: 'invalid-origin' });
    expect(await store.edit('missing', { username: 'z' })).toEqual({ ok: false, reason: 'not-found' });
  });

  it('marks an entry used, deletes one and deletes all', async () => {
    const store = newStore();
    const a = await store.add({ origin: 'https://a.test', username: 'u', password: pw('p') });
    await store.add({ origin: 'https://b.test', username: 'u', password: pw('p') });
    const id = a.ok ? a.value.entry.id : '';
    clock = 5000;
    expect(await store.markUsed(id)).toMatchObject({ ok: true, value: { lastUsedAt: 5000 } });
    expect((await store.delete(id)).ok).toBe(true);
    expect(await store.delete(id)).toEqual({ ok: false, reason: 'not-found' });
    expect(await store.deleteAll()).toEqual({ ok: true, value: 1 });
    await expect(stat(filePath)).rejects.toThrow();
    // Still usable afterwards.
    expect((await store.add({ origin: 'https://c.test', username: 'u', password: pw('p') })).ok).toBe(true);
  });

  it('imports rows, counting duplicates and conflicts and keeping the saved password', async () => {
    const store = newStore();
    const saved = await store.add({ origin: 'https://a.test', username: 'u', password: pw('saved') });
    const id = saved.ok ? saved.value.entry.id : '';
    const summary = await store.importRows([
      { origin: 'https://a.test/login', username: 'u', password: pw('saved') },
      { origin: 'https://a.test', username: 'u', password: pw('other') },
      { origin: 'https://b.test', username: 'v', password: pw('new') },
      { origin: 'ftp://c.test', username: 'v', password: pw('new') },
    ]);
    expect(summary).toEqual({
      ok: true,
      value: { imported: 1, duplicates: 1, conflicts: 1, invalid: 1, undecryptable: 0 },
    });
    expect(await store.getPassword(id)).toEqual({ ok: true, value: pw('saved') });
  });
});

describe('siteToBrowserPasswordOrigin', () => {
  it('reads a bare host as https and keeps an explicit scheme', () => {
    expect(siteToBrowserPasswordOrigin('github.com')).toBe('https://github.com');
    expect(siteToBrowserPasswordOrigin('http://a.test:8080/login')).toBe('http://a.test:8080');
    expect(siteToBrowserPasswordOrigin('  ')).toBeNull();
    expect(siteToBrowserPasswordOrigin('ftp://a.test')).toBeNull();
  });
});

describe('password vault registry', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6046-vaults-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('keeps no vault for Incognito and one store per profile file', async () => {
    const vaults = createPasswordVaults({ passwordsDir: dir, seal: await readySeal(), machine: 'box-7' });
    expect(vaults.vaultFor('incognito')).toBeNull();
    expect(vaults.vaultFor('default')).toBe(vaults.vaultFor('default'));
    expect(vaults.vaultFor('a/b')?.filePath).toBe(join(dir, 'a%2Fb.vault.json'));
  });

  it('forgets a profile by deleting its vault file', async () => {
    const vaults = createPasswordVaults({ passwordsDir: dir, seal: await readySeal(), machine: 'box-7' });
    await vaults.vaultFor('work')!.add({ origin: 'https://a.test', username: 'u', password: pw('p') });
    const file = vaultFilePath(dir, 'work');
    await stat(file);
    expect(await vaults.forget('work')).toBe(true);
    await expect(stat(file)).rejects.toThrow();
    // A new store for the same profile starts empty.
    const list = await vaults.vaultFor('work')!.list();
    expect(list.ok && list.value.entries).toEqual([]);
  });
});
