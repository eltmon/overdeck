/** The local mirror of the hosted refs, against the real Worker (PAN-4297 WI-5). */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VAULT_CONFIG_DEFAULTS } from '../../../../src/lib/vault/config.js';
import { HEADER_REF_NAME, encryptRef, refName } from '../../../../src/lib/vault/format.js';
import { createVaultKey, deriveSubkeys } from '../../../../src/lib/vault/identity.js';
import { refVersion, type MirrorState } from '../../../../src/lib/vault/store/hosted-mirror.js';
import { VaultOfflineError, type RefOp, type VaultStore } from '../../../../src/lib/vault/store/types.js';
import { syncOnce } from '../../../../src/lib/vault/sync.js';
import { accountFor, hostedMachine, type TestMachine } from '../../../helpers/vault/hosted-machine.ts';
import { startVaultWorker, type VaultWorker } from '../../../helpers/vault/vault-worker.ts';

const REF = `r/${'a'.repeat(40)}`;
const text = async (store: VaultStore, name: string) => {
  const ref = await store.readRef(name);
  return ref === null ? null : Buffer.from(ref.value).toString();
};
const versionOf = async (store: VaultStore, name: string) => (await store.readRef(name))!.version;

let worker: VaultWorker;
let folder: string;
let users = 0;
const originalHome = process.env.OVERDECK_HOME;
beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), 'pan-vault-mirror-'));
  process.env.OVERDECK_HOME = join(folder, '.overdeck');
  worker = await startVaultWorker();
}, 60_000);
afterAll(async () => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await worker?.dispose();
  rmSync(folder, { recursive: true, force: true });
});

const HEADER: RefOp = { name: HEADER_REF_NAME, expectedVersion: null, value: Buffer.from('h') };

/** Two computers of one account without a vault. */
async function twoNewMachines() {
  const user = ++users;
  const token = await worker.setUser(user);
  return { user, token, a: hostedMachine(worker, token, folder), b: hostedMachine(worker, token, folder) };
}

/** Two computers of one account; `a` has set up its vault. */
async function twoMachines() {
  const machines = await twoNewMachines();
  expect(await (await machines.a.open()).casRefs([HEADER])).toBe('ok');
  return machines;
}

const stateOf = (machine: TestMachine) => JSON.parse(readFileSync(join(machine.root, 'state.json'), 'utf8')) as MirrorState;
/** The file with the value of this ref in the mirror. */
const refFile = (machine: TestMachine, name: string) => join(machine.root, stateOf(machine).refs, name);

// Two tests move thousands of refs, which takes seconds on a busy computer.
describe('the mirror', { timeout: 60_000 }, () => {
  it('an idle sync of 2,000 refs sends two requests', async () => {
    const { a } = await twoMachines();
    const keys = deriveSubkeys(createVaultKey());
    const ops = await Promise.all(
      Array.from({ length: 2000 }, async (_, n): Promise<RefOp> => {
        const name = refName('record', `v-${n}`, keys.K_ref);
        return { name, expectedVersion: null, value: await encryptRef(name, { v: 1, type: 'session', vaultId: `v-${n}`, tombstone: true }, keys) };
      }),
    );
    expect(await (await a.open()).casRefs(ops)).toBe('ok');
    const config = { ...VAULT_CONFIG_DEFAULTS, backend: 'overdeck://vault' };
    expect(await syncOnce({ store: await a.open(), keys, config })).toMatchObject({ records: 2000, refused: null, offline: false });

    a.requests.length = 0;
    const idle = await syncOnce({ store: await a.open(), keys, config });
    expect(idle).toMatchObject({ records: 2000, unreadable: 0 });
    expect(a.requests).toEqual(['GET /v1/refs', 'POST /v1/refs/batch']);
  });

  it('two machines write one ref: one wins, and the other reads the winning value without a refresh', async () => {
    const { a, b } = await twoMachines();
    const [storeA, storeB] = [await a.open(), await b.open()];
    await storeA.casRef(REF, null, Buffer.from('base'));
    await storeB.refresh();
    const version = await versionOf(storeB, REF);
    expect(await storeA.casRef(REF, version, Buffer.from('from a'))).toBe('ok');
    expect(await storeB.casRef(REF, version, Buffer.from('from b'))).toBe('conflict');
    expect(await text(storeB, REF)).toBe('from a');
    expect(await storeB.casRef(REF, await versionOf(storeB, REF), Buffer.from('b again'))).toBe('ok');
    await storeA.refresh();
    expect(await text(storeA, REF)).toBe('b again');
  });

  it('a write on top of what another machine wrote pulls that too', async () => {
    const { a, b } = await twoMachines();
    const [storeA, storeB] = [await a.open(), await b.open()];
    await storeA.casRef(REF, null, Buffer.from('from a'));
    expect(await storeB.casRef('m/1', null, Buffer.from('m'))).toBe('ok');
    expect(await text(storeB, REF)).toBe('from a');
  });

  it.each(['a wrong value', 'a missing file'])('a mirror with %s recovers after one conflict', async (kind) => {
    const { a } = await twoMachines();
    const store = await a.open();
    await store.casRefs([{ name: REF, expectedVersion: null, value: Buffer.from('right') }, { name: 'r/2', expectedVersion: null, value: Buffer.from('two') }]);
    const file = refFile(a, REF);
    if (kind === 'a wrong value') writeFileSync(file, 'wrong');
    else rmSync(file);
    const expected = kind === 'a wrong value' ? refVersion(Buffer.from('wrong')) : null;
    expect(await store.casRef(REF, expected, Buffer.from('new'))).toBe('conflict');
    expect(await text(store, REF)).toBe('right');
    expect(await store.listRefs('r/')).toHaveLength(2);
    expect(await store.casRef(REF, await versionOf(store, REF), Buffer.from('new'))).toBe('ok');
  });

  it('a rotation of 3,000 refs goes in parts, arrives whole and is refused whole', async () => {
    const { a, b } = await twoMachines();
    const [storeA, storeB] = [await a.open(), await b.open()];
    const name = (n: number) => `r/${n}`;
    const ops = (value: string, expected: (n: number) => string | null): RefOp[] =>
      Array.from({ length: 3000 }, (_, n) => ({ name: name(n), expectedVersion: expected(n), value: Buffer.from(`${value} ${n}`) }));
    a.requests.length = 0;
    expect(await storeA.casRefs(ops('old', () => null))).toBe('ok');
    expect(a.requests.filter((request) => request.startsWith('POST'))).toHaveLength(6);

    await storeB.refresh();
    expect(await storeB.listRefs('r/')).toHaveLength(3000);
    const old = (n: number) => refVersion(Buffer.from(`old ${n}`));
    expect(await storeB.casRefs(ops('new', old))).toBe('ok');
    expect(await storeA.casRefs(ops('late', old))).toBe('conflict');
    const values = await Promise.all((await storeA.listRefs('r/')).map((ref) => text(storeA, ref.name)));
    expect(values).toHaveLength(3000);
    expect(values.every((value) => value!.startsWith('new '))).toBe(true);
  });

  it('a commit whose answer is lost is reported as offline and never sent again', async () => {
    const { a } = await twoMachines();
    const store = await a.open();
    a.requests.length = 0;
    a.network = async (input, init) => {
      const res = await fetch(input, init);
      if (init?.method === 'POST') throw new TypeError('fetch failed');
      return res;
    };
    await expect(store.casRef(REF, null, Buffer.from('landed'))).rejects.toThrow(VaultOfflineError);
    expect(a.requests).toEqual(['POST /v1/refs/batch']);
    a.network = fetch;
    await store.refresh();
    expect(await text(store, REF)).toBe('landed');
  });

  it('a commit that was confirmed succeeds although the pull after it fails', async () => {
    const { a } = await twoNewMachines();
    const store = await a.open();
    a.network = async (input, init) => {
      if (init?.method === 'GET') throw new TypeError('fetch failed');
      return fetch(input, init);
    };
    // The first write of a vault needs a pull, for the id of the new vault.
    expect(await store.casRef(REF, null, Buffer.from('landed'))).toBe('ok');
    a.network = fetch;
    await store.refresh();
    expect(await text(store, REF)).toBe('landed');
  });

  it('a confirmed commit is readable although another computer wrote and the pull fails', async () => {
    const { a, b } = await twoMachines();
    const [storeA, storeB] = [await a.open(), await b.open()];
    await storeA.casRef(REF, null, Buffer.from('old'));
    await storeB.refresh();
    expect(await storeB.casRef('m/1', null, Buffer.from('from b'))).toBe('ok');
    const { seq } = stateOf(a);

    a.network = async (input, init) => {
      if (init?.method === 'GET') throw new TypeError('fetch failed');
      return fetch(input, init);
    };
    expect(await storeA.casRef(REF, await versionOf(storeA, REF), Buffer.from('new'))).toBe('ok');
    a.requests.length = 0;
    expect(await text(storeA, REF)).toBe('new');
    expect(a.requests).toEqual([]);
    expect(stateOf(a).seq).toBe(seq);

    a.network = fetch;
    await storeA.refresh();
    expect(await text(storeA, REF)).toBe('new');
    expect(await text(storeA, 'm/1')).toBe('from b');
  });

  it('opens without a request once it has a state, also signed out', async () => {
    const { a } = await twoMachines();
    await (await a.open()).casRef(REF, null, Buffer.from('x'));
    a.requests.length = 0;
    expect(await text(await a.open(), REF)).toBe('x');
    const signedOut = await a.open({ account: null });
    expect(await text(signedOut, REF)).toBe('x');
    expect(a.requests).toEqual([]);
    await expect(signedOut.refresh()).rejects.toMatchObject({ code: 'signed-out' });
  });

  it('pulls everything again when its state cannot be read', async () => {
    const { a } = await twoMachines();
    await (await a.open()).casRef(REF, null, Buffer.from('x'));
    writeFileSync(refFile(a, 'r/leftover'), 'not in the vault');
    writeFileSync(join(a.root, 'state.json'), '{"seq":');
        const store = await a.open();
    expect((await store.listRefs('')).map((ref) => ref.name)).toEqual([HEADER_REF_NAME, REF]);
  });

  it('a state without a header leads to a full pull', async () => {
    const { a } = await twoMachines();
    await (await a.open()).casRef(REF, null, Buffer.from('x'));
    rmSync(refFile(a, HEADER_REF_NAME));
    a.requests.length = 0;
    const store = await a.open();
    expect(a.requests).toEqual(['GET /v1/refs']);
    expect(await text(store, HEADER_REF_NAME)).toBe('h');
    expect(await text(store, REF)).toBe('x');
  });

  it('a vault that nobody has set up is pulled once', async () => {
    const { a } = await twoNewMachines();
    await a.open();
    expect(stateOf(a).seq).toBe(0);
    a.requests.length = 0;
    expect(await (await a.open()).listRefs('')).toEqual([]);
    expect(a.requests).toEqual([]);
  });

  it('shows nothing of another account that signs in on the same computer', async () => {
    const { a } = await twoMachines();
    await (await a.open()).casRef(REF, null, Buffer.from('of the first account'));
    const other = await a.open({ account: accountFor(await worker.setUser(++users), 2) });
    expect(await other.listRefs('')).toEqual([]);
  });

  it('says once that the vault is gone, and then shows the empty vault', async () => {
    const { a, user } = await twoNewMachines();
    const store = await a.open();
    await store.casRefs([HEADER, { name: REF, expectedVersion: null, value: Buffer.from('x') }]);
    // Another, empty vault behind the same token: what a lapse leaves.
    await worker.setUser(user, { userId: `emptied-${user}` });
    await expect(store.refresh()).rejects.toMatchObject({ code: 'vault-gone' });
    expect(await store.listRefs('')).toEqual([]);
    await expect(store.refresh()).resolves.toBeUndefined();
    expect(await store.casRef(HEADER_REF_NAME, null, Buffer.from('new'))).toBe('ok');
    expect(await text(store, HEADER_REF_NAME)).toBe('new');
  });

  it('two processes that write at the same time lose nothing', async () => {
    const { a } = await twoMachines();
    const stores = [await a.open(), await a.open(), await a.open()];
    const results = await Promise.all(Array.from({ length: 12 }, (_, n) => stores[n % 3]!.casRef(`r/${n}`, null, Buffer.from(String(n)))));
    expect(results.every((result) => result === 'ok')).toBe(true);
    for (const store of stores) expect(await store.listRefs('r/')).toHaveLength(12);
  });
});
