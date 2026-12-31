import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureEnvironmentIdentity } from '../../../../src/lib/environment-identity.js';
import { adoptRecord, forkRecordAtVersion } from '../../../../src/lib/vault/adopt.js';
import { VAULT_CONFIG_DEFAULTS, type VaultConfig } from '../../../../src/lib/vault/config.js';
import { encryptRef, refName } from '../../../../src/lib/vault/format.js';
import { createVaultKey, deriveSubkeys } from '../../../../src/lib/vault/identity.js';
import { readListCache } from '../../../../src/lib/vault/local-index.js';
import { settle } from '../../../../src/lib/vault/settle.js';
import { DirVaultStore } from '../../../../src/lib/vault/store/dir.js';
import { refusal } from '../../../../src/lib/vault/store/refusals.js';
import { VaultOfflineError } from '../../../../src/lib/vault/store/types.js';
import { createSyncLoop, syncOnce } from '../../../../src/lib/vault/sync.js';

const keys = deriveSubkeys(createVaultKey());
const SESSION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function user(text: string, cwd: string): string {
  return JSON.stringify({ type: 'user', sessionId: SESSION, cwd, message: { role: 'user', content: text } });
}

describe('vault sync: syncOnce', () => {
  let root: string;
  let homeA: string;
  let homeB: string;
  let cwd: string;
  let store: DirVaultStore;
  let config: VaultConfig;
  let originalHome: string | undefined;

  const useHome = (home: string) => { process.env.OVERDECK_HOME = home; };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'pan-vault-sync-'));
    homeA = join(root, 'machine-a', '.overdeck');
    homeB = join(root, 'machine-b', '.overdeck');
    cwd = join(root, 'proj');
    mkdirSync(cwd, { recursive: true });
    originalHome = process.env.OVERDECK_HOME;
    store = await DirVaultStore.open(join(root, 'backend'));
    config = { ...VAULT_CONFIG_DEFAULTS, exclude: { paths: [], origins: [], sessions: [] }, backend: 'dir' };
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(root, { recursive: true, force: true });
  });

  it('ac1: a record settled on A appears in B list cache owned by A', async () => {
    useHome(homeA);
    const nativePath = join(root, 'a-session.jsonl');
    writeFileSync(nativePath, `${user('the distinctive title line', cwd)}\n`);
    const saved = await settle({ nativePath, harness: 'claude-code', store, keys, config });
    expect(saved.verdict).toBe('append');
    const a = await ensureEnvironmentIdentity();
    const reportA = await syncOnce({ store, keys, config });
    expect(reportA.offline).toBe(false);
    expect(reportA.records).toBe(1);
    expect((await readListCache())[0]).toMatchObject({ title: 'the distinctive title line', ownerIsHere: true, ownerLabel: a.label });
    expect(reportA.machines.map((machine) => machine.environmentId)).toEqual([a.environmentId]);

    // A grew its transcript: the next sync settles it without an explicit save.
    appendFileSync(nativePath, `${user('more', cwd)}\n`);
    const reportA2 = await syncOnce({ store, keys, config });
    expect(reportA2.settled).toHaveLength(1);
    expect(reportA2.settled[0]!.result).toMatchObject({ verdict: 'append', lines: 1 });

    useHome(homeB);
    const b = await ensureEnvironmentIdentity();
    expect(b.environmentId).not.toBe(a.environmentId);
    const reportB = await syncOnce({ store, keys, config });
    expect(reportB.offline).toBe(false);
    expect(reportB.settled).toEqual([]);
    const rows = await readListCache();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      vaultId: (saved as { vaultId: string }).vaultId,
      title: 'the distinctive title line',
      harness: 'claude-code',
      ownerLabel: a.label,
      ownerIsHere: false,
      tombstone: false,
    });
    expect(reportB.machines.map((machine) => machine.environmentId).sort()).toEqual([a.environmentId, b.environmentId].sort());
  });

  it('one transcript whose settlement throws is reported and does not stop the cycle', async () => {
    useHome(homeA);
    const good = join(root, 'good.jsonl');
    writeFileSync(good, `${user('fine', cwd)}\n`);
    expect((await settle({ nativePath: good, harness: 'claude-code', store, keys, config })).verdict).toBe('append');
    // An owned entry whose "file" is a directory: readFile throws EISDIR inside settle.
    const { setOwnedTail } = await import('../../../../src/lib/vault/local-index.js');
    const broken = join(root, 'broken-dir');
    mkdirSync(broken);
    await setOwnedTail(broken, { vaultId: 'v-broken', harness: 'claude-code', tail: { lineCount: 0, byteOffset: 0, lastHashes: [] } });
    appendFileSync(good, `${user('more', cwd)}\n`);
    const report = await syncOnce({ store, keys, config });
    expect(report.offline).toBe(false);
    expect(report.errors).toEqual([{ nativePath: broken, message: expect.stringMatching(/EISDIR|directory/i) }]);
    expect(report.settled.map((entry) => entry.nativePath)).toEqual([good]);
    expect(report.settled[0]!.result).toMatchObject({ verdict: 'append', lines: 1 });
    expect(report.records).toBe(1);
  });

  describe('a store that refuses', () => {
    const FULL = refusal({ code: 'quota', usedBytes: 2 ** 30, capBytes: 2 ** 30 });
    let paths: string[];

    /** Two settled transcripts that have grown since, and a record of another machine. */
    beforeEach(async () => {
      useHome(homeB);
      const foreign = join(root, 'foreign.jsonl');
      writeFileSync(foreign, `${user('from the other machine', cwd)}\n`);
      await settle({ nativePath: foreign, harness: 'claude-code', store, keys, config });
      useHome(homeA);
      paths = [join(root, 'one.jsonl'), join(root, 'two.jsonl')];
      for (const path of paths) {
        writeFileSync(path, `${user('first', cwd)}\n`);
        await settle({ nativePath: path, harness: 'claude-code', store, keys, config });
        appendFileSync(path, `${user('refused at first', cwd)}\n`);
      }
    });

    it('for lack of space: settling stops, every record is still pulled, and the next sync saves the lines', async () => {
      const put = vi.spyOn(store, 'putObjects').mockRejectedValue(FULL);
      const report = await syncOnce({ store, keys, config });
      expect(put).toHaveBeenCalledTimes(1);
      expect(report).toMatchObject({ offline: false, settled: [], errors: [], records: 3, refused: { code: 'quota', message: FULL.message } });
      expect(report.machines, 'a refused transcript does not stop the machine ref').toHaveLength(1);
      expect(await readListCache()).toHaveLength(3);

      put.mockRestore();
      const next = await syncOnce({ store, keys, config });
      expect(next.refused).toBeNull();
      expect(next.settled.map((entry) => entry.result)).toEqual([expect.objectContaining({ verdict: 'append', lines: 1 }), expect.objectContaining({ verdict: 'append', lines: 1 })]);
    });

    it('one object as too large: an error of that transcript, and the others are settled', async () => {
      vi.spyOn(store, 'putObjects').mockRejectedValueOnce(refusal({ code: 'object-too-large', maxBytes: 90 * 2 ** 20 }));
      const report = await syncOnce({ store, keys, config });
      expect(report.errors).toEqual([{ nativePath: paths[0], message: refusal({ code: 'object-too-large', maxBytes: 90 * 2 ** 20 }).message }]);
      expect(report.settled.map((entry) => entry.nativePath)).toEqual([paths[1]]);
      expect(report.refused).toBeNull();
    });

    it('the machine ref: the records are still pulled', async () => {
      for (const path of paths) await settle({ nativePath: path, harness: 'claude-code', store, keys, config });
      vi.spyOn(store, 'casRef').mockRejectedValue(refusal({ code: 'machine-limit', max: 2 }));
      expect(await syncOnce({ store, keys, config })).toMatchObject({ records: 3, refused: { code: 'machine-limit' } });
    });

    it('the first pull: the cycle ends and the list stays as it was', async () => {
      await syncOnce({ store, keys, config });
      vi.spyOn(store, 'refresh').mockRejectedValue(refusal({ code: 'signed-out' }));
      appendFileSync(paths[0]!, `${user('later', cwd)}\n`);
      const put = vi.spyOn(store, 'putObjects');
      expect(await syncOnce({ store, keys, config })).toMatchObject({ offline: false, settled: [], refused: { code: 'signed-out' } });
      expect(put).not.toHaveBeenCalled();
      expect(await readListCache()).toHaveLength(3);
    });

    it('a lost connection after a refusal is still offline', async () => {
      vi.spyOn(store, 'putObjects').mockRejectedValue(FULL);
      vi.spyOn(store, 'casRef').mockRejectedValue(new VaultOfflineError('gone'));
      expect((await syncOnce({ store, keys, config })).offline).toBe(true);
    });
  });

  it('ac2: a ref whose type is "task" is skipped without error', async () => {
    useHome(homeA);
    const taskName = refName('record', 'task-1', keys.K_ref);
    await store.casRef(taskName, null, await encryptRef(taskName, { v: 1, type: 'task', vaultId: 'task-1' } as never, keys));
    const tombName = refName('record', 'gone', keys.K_ref);
    await store.casRef(tombName, null, await encryptRef(tombName, { v: 1, type: 'session', vaultId: 'gone', tombstone: true }, keys));
    const report = await syncOnce({ store, keys, config });
    expect(report.offline).toBe(false);
    expect(report.skipped).toBe(1);
    expect(report.records).toBe(1);
    expect(await readListCache()).toEqual([expect.objectContaining({ vaultId: 'gone', tombstone: true })]);
  });

  it('tolerant.ac1: a ref sealed under an unknown key is counted unreadable and sync completes', async () => {
    useHome(homeA);
    const nativePath = join(root, 'a-session.jsonl');
    writeFileSync(nativePath, `${user('a readable conversation', cwd)}\n`);
    const saved = await settle({ nativePath, harness: 'claude-code', store, keys, config });
    expect(saved.verdict).toBe('append');
    const unknown = deriveSubkeys(createVaultKey());
    const junkRecord = `r/${'0'.repeat(40)}`;
    const junkMachine = `m/${'1'.repeat(40)}`;
    await store.casRef(junkRecord, null, await encryptRef(junkRecord, { v: 1, type: 'session', vaultId: 'junk', tombstone: true }, unknown));
    await store.casRef(junkMachine, null, Buffer.from('not an envelope'));

    const report = await syncOnce({ store, keys, config });
    expect(report.offline).toBe(false);
    expect(report.unreadable).toBe(2);
    expect(report.retired).toBe(0);
    expect(report.records).toBe(1);
    expect(report.machines).toHaveLength(1);
    expect((await readListCache()).map((row) => row.vaultId)).toEqual([(saved as { vaultId: string }).vaultId]);
  });

  it('tolerant.ac2: a retired-ref marker under a ring key is counted retired, not listed', async () => {
    useHome(homeA);
    const retired = deriveSubkeys(createVaultKey());
    const current = { ...keys, previous: [deriveSubkeys(createVaultKey()), retired] };
    const marker = { v: 1 as const, type: 'retired' as const, at: '2026-09-29T00:00:00.000Z' };
    const oldRecord = refName('record', 'moved', retired.K_ref);
    const oldMachine = refName('machine', 'env-old', retired.K_ref);
    await store.casRef(oldRecord, null, await encryptRef(oldRecord, marker, retired));
    await store.casRef(oldMachine, null, await encryptRef(oldMachine, marker, retired));
    const liveName = refName('record', 'moved', current.K_ref);
    await store.casRef(liveName, null, await encryptRef(liveName, { v: 1, type: 'session', vaultId: 'moved', tombstone: true }, current));

    const report = await syncOnce({ store, keys: current, config });
    expect(report.offline).toBe(false);
    expect(report.retired).toBe(2);
    expect(report.unreadable).toBe(0);
    expect(report.skipped).toBe(0);
    expect(report.records).toBe(1);
    expect((await readListCache()).map((row) => row.vaultId)).toEqual(['moved']);
    // Without the ring the same markers are unreadable, and sync still completes.
    const blind = await syncOnce({ store, keys, config });
    expect(blind.retired).toBe(0);
    expect(blind.unreadable).toBe(2);
  });

  it('list-cache-parent.ac1: a P-6 settlement fork row carries parentVaultId and forkKind "settlement"', async () => {
    useHome(homeA);
    const nativePath = join(root, 'a-session.jsonl');
    writeFileSync(nativePath, `${user('first', cwd)}\n`);
    const saved = await settle({ nativePath, harness: 'claude-code', store, keys, config });
    if (saved.verdict !== 'append') throw new Error(`expected append, got ${saved.verdict}`);
    const vaultId = saved.vaultId;

    useHome(homeB);
    const adopted = await adoptRecord({ vaultId, store, keys, targetCwd: cwd, projectsRoot: join(root, 'projects-b') });
    expect(adopted.adopted).toBe(true);

    useHome(homeA);
    appendFileSync(nativePath, `${user('typed on A later', cwd)}\n`);
    const later = await settle({ nativePath, harness: 'claude-code', store, keys, config });
    expect(later).toMatchObject({ verdict: 'append', forkedFrom: { vaultId, version: 1 } });
    if (later.verdict !== 'append') throw new Error(`expected append, got ${later.verdict}`);
    const forkId = later.vaultId;

    const report = await syncOnce({ store, keys, config });
    expect(report.offline).toBe(false);
    const rows = await readListCache();
    expect(rows.find((row) => row.vaultId === forkId)).toMatchObject({ parentVaultId: vaultId, forkKind: 'settlement' });
    const parentRow = rows.find((row) => row.vaultId === vaultId);
    expect(parentRow).not.toHaveProperty('parentVaultId');
    expect(parentRow).not.toHaveProperty('forkKind');
  });

  it('list-cache-parent.ac2: a forkRecordAtVersion row carries forkKind "version"', async () => {
    useHome(homeA);
    const nativePath = join(root, 'a-session.jsonl');
    writeFileSync(nativePath, `${user('first', cwd)}\n`);
    const saved = await settle({ nativePath, harness: 'claude-code', store, keys, config });
    if (saved.verdict !== 'append') throw new Error(`expected append, got ${saved.verdict}`);
    const vaultId = saved.vaultId;

    const fork = await forkRecordAtVersion({ vaultId, version: 1, store, keys });
    const report = await syncOnce({ store, keys, config });
    expect(report.offline).toBe(false);
    const rows = await readListCache();
    expect(rows.find((row) => row.vaultId === fork.vaultId)).toMatchObject({ parentVaultId: vaultId, forkKind: 'version' });
  });

  it('an offline refresh returns { offline: true } and touches nothing', async () => {
    useHome(homeA);
    const offlineStore = { ...store, refresh: async () => { const { VaultOfflineError } = await import('../../../../src/lib/vault/store/types.js'); throw new VaultOfflineError('down'); } };
    const report = await syncOnce({ store: offlineStore as never, keys, config });
    expect(report).toMatchObject({ offline: true, settled: [], records: 0 });
    expect(await readListCache()).toEqual([]);
  });
});

describe('vault sync: createSyncLoop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ac3: offline cycles back off exponentially, capped at intervalSec, without throwing', async () => {
    const calls: number[] = [];
    const run = vi.fn(async () => {
      calls.push(Date.now());
      return { offline: true };
    });
    const loop = createSyncLoop({ intervalSec: 60, run, initialBackoffSec: 5 });
    loop.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    const expectedDelays = [5_000, 10_000, 20_000, 40_000, 60_000, 60_000];
    for (const delay of expectedDelays) {
      expect(loop.nextDelayMs()).toBe(delay);
      await vi.advanceTimersByTimeAsync(delay - 1);
      const before = run.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledTimes(before + 1);
    }
    const gaps = calls.slice(1).map((time, i) => time - calls[i]!);
    expect(gaps).toEqual(expectedDelays);
    loop.stop();
    expect(loop.nextDelayMs()).toBeNull();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(run).toHaveBeenCalledTimes(expectedDelays.length + 1);
  });

  it('a successful cycle resets the backoff and reschedules at the interval', async () => {
    let offline = true;
    const run = vi.fn(async () => ({ offline }));
    const loop = createSyncLoop({ intervalSec: 30, run, initialBackoffSec: 5 });
    loop.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(loop.nextDelayMs()).toBe(5_000);
    offline = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(loop.nextDelayMs()).toBe(30_000);
    offline = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(loop.nextDelayMs()).toBe(5_000);
    loop.stop();
  });

  it('firstDelayMs holds back the first cycle of the first start only (PAN-7440)', async () => {
    const run = vi.fn(async () => ({ offline: false }));
    const loop = createSyncLoop({ intervalSec: 30, run, firstDelayMs: 12_000 });
    loop.start();
    expect(loop.nextDelayMs()).toBe(12_000);
    await vi.advanceTimersByTimeAsync(11_999);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(loop.nextDelayMs()).toBe(30_000);
    loop.stop();
    loop.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    loop.stop();
  });

  it('a throwing run counts as offline and reports the error', async () => {
    const onError = vi.fn();
    const loop = createSyncLoop({ intervalSec: 10, run: async () => { throw new Error('boom'); }, initialBackoffSec: 2, onError });
    loop.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
    expect(loop.nextDelayMs()).toBe(2_000);
    loop.stop();
  });
});
