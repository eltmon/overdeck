/** Routes of the vault Worker: tokens, the wire checks, keywrap and discovery (PAN-4297 WI-1). */
import { describe, expect, it } from 'vitest';
import {
  BATCH_PART_MAX_OPS,
  HOSTED_VAULT_BACKEND,
  KEYWRAP_MAX_BYTES,
  REF_VALUE_MAX_BYTES,
  REQUEST_MAX_BYTES,
} from '../../../../src/lib/vault/store/hosted-wire.ts';
import { FREE, NOW, b64, bytes, sha256, testWorker, tokenFor } from './helpers.ts';

const HEADER = 'h/header';
const BATCH = '11111111-1111-4111-8111-111111111111';
const batch = (ops: unknown[], over: Record<string, unknown> = {}) => ({ batchId: BATCH, part: 0, ops, commit: true, ...over });
const put = (name: string, text: string) => ({ name, expected: null, value: b64(text) });

const ROUTES: Array<[string, string]> = [
  ['GET', '/v1/vault'],
  ['GET', '/v1/refs'],
  ['POST', '/v1/refs/batch'],
  ['GET', '/v1/keywrap'],
  ['PUT', '/v1/keywrap'],
  ['DELETE', '/v1/keywrap'],
  ['GET', `/v1/objects/${'a'.repeat(40)}`],
  ['HEAD', `/v1/objects/${'a'.repeat(40)}`],
  ['PUT', `/v1/objects/${'a'.repeat(40)}`],
];

describe('sign-in', () => {
  it.each(ROUTES)('%s %s needs a valid device token and touches no storage without one', async (method, path) => {
    const t = testWorker();
    const body = method === 'POST' || method === 'PUT' ? bytes('x') : undefined;
    for (const token of [null, 'nonsense', tokenFor(404)]) {
      const res = await t.request(method, path, token, body);
      expect(res.status, String(token)).toBe(401);
      if (method !== 'HEAD') expect(await res.json()).toEqual({ error: 'invalid_token' });
    }
    expect(t.verified, 'a malformed token never reaches the account service').toEqual([tokenFor(404)]);
    expect(t.opened).toEqual([]);
    expect(t.files.calls).toEqual([]);
  });

  it('answers 403 for an ended grant, 401 for a removed device and 503 without an account service', async () => {
    const t = testWorker();
    const answer = (verifyDevice: typeof t.env.ACCOUNT.verifyDevice) => {
      t.env.ACCOUNT.verifyDevice = verifyDevice;
      return t.request('GET', '/v1/keywrap', tokenFor(1));
    };
    const ended = await answer(async () => ({ ok: false, error: 'grant_expired' }));
    expect([ended.status, await ended.json()]).toEqual([403, { error: 'grant_expired' }]);
    const removed = await answer(async () => ({ ok: false, error: 'device_revoked' }));
    expect([removed.status, await removed.json()]).toEqual([401, { error: 'device_revoked' }]);
    const down = await answer(async () => {
      throw new Error('no answer');
    });
    expect([down.status, await down.json()]).toEqual([503, { error: 'account_unavailable' }]);
    expect(t.opened).toEqual([]);
  });

  it('limits requests per address and per token before it asks the account service', async () => {
    const t = testWorker();
    const token = t.addUser(1);
    const keys: string[] = [];
    const limiter = (success: boolean) => ({ limit: async ({ key }: { key: string }) => (keys.push(key), { success }) }) as RateLimit;
    for (const limits of [{ IP_LIMIT: limiter(false) }, { IP_LIMIT: limiter(true), REQUEST_LIMIT: limiter(false) }]) {
      Object.assign(t.env, limits);
      const res = await t.request('GET', '/v1/vault', token);
      expect([res.status, res.headers.get('Retry-After'), await res.json()]).toEqual([429, '60', { error: 'rate_limited' }]);
    }
    expect(t.verified).toEqual([]);
    expect(keys.join()).not.toContain(token);
    expect(keys.at(-1)).toBe(sha256(bytes(token)));
  });

  it('/healthz needs no token and says whether the bindings are there', async () => {
    const t = testWorker();
    expect(await (await t.request('GET', '/healthz', null)).json()).toEqual({ ok: true, configured: true });
    delete (t.env as Partial<typeof t.env>).ACCOUNT;
    expect(await (await t.request('GET', '/healthz', null)).json()).toEqual({ ok: true, configured: false });
  });

  it('answers 404 for another path and 405 for another method', async () => {
    const t = testWorker();
    expect((await t.request('GET', '/v1/other', null)).status).toBe(404);
    const res = await t.request('POST', '/v1/keywrap', null, bytes('x'));
    expect([res.status, res.headers.get('Allow')]).toEqual([405, 'GET, PUT, DELETE']);
  });
});

describe('two accounts', () => {
  it('never see each other\'s refs, keywrap or vault', async () => {
    const t = testWorker();
    const [a, b] = [t.addUser(1), t.addUser(2)];
    expect((await t.request('POST', '/v1/refs/batch', a, batch([put(HEADER, 'secret of a')]))).status).toBe(200);
    expect((await t.request('PUT', '/v1/keywrap', a, bytes('keywrap of a'))).status).toBe(204);
    const mine = (await (await t.request('GET', '/v1/vault', a)).json()) as { vaultId: string };

    expect(await (await t.request('GET', '/v1/vault', b)).json()).toMatchObject({ exists: false, vaultId: null });
    for (const path of ['/v1/refs', `/v1/refs?since=0&vault=${mine.vaultId}`]) {
      expect(await (await t.request('GET', path, b)).json()).toMatchObject({ vaultId: null, refs: [] });
    }
    expect((await t.request('GET', '/v1/keywrap', b)).status).toBe(404);
  });
});

describe('POST /v1/refs/batch', () => {
  it('stages with 202, commits with 200 and answers 412 to a wrong version', async () => {
    const t = testWorker();
    const token = t.addUser(1);
    const staged = await t.request('POST', '/v1/refs/batch', token, batch([put(HEADER, 'h')], { commit: false }));
    expect(staged.status).toBe(202);
    const done = await t.request('POST', '/v1/refs/batch', token, batch([put('r/1', 'one')], { part: 1 }));
    expect([done.status, await done.json()]).toEqual([200, { prevSeq: 0, seq: expect.any(Number) }]);
    const conflict = await t.request('POST', '/v1/refs/batch', token, batch([put('r/1', 'two')]));
    expect([conflict.status, await conflict.json()]).toEqual([412, { error: 'conflict' }]);
    const pulled = (await (await t.request('GET', '/v1/refs', token)).json()) as { refs: Array<{ name: string; value: string }> };
    expect(pulled.refs.map((ref) => [ref.name, Buffer.from(ref.value, 'base64').toString()])).toEqual([[HEADER, 'h'], ['r/1', 'one']]);
  });

  it('answers 409 when the earlier parts are gone', async () => {
    const t = testWorker();
    const res = await t.request('POST', '/v1/refs/batch', t.addUser(1), batch([put('r/1', 'x')], { part: 1 }));
    expect([res.status, await res.json()]).toEqual([409, { error: 'batch_expired' }]);
  });

  it.each<[string, unknown]>([
    ['no JSON', bytes('{')],
    ['no object', []],
    ['no batch id', batch([put('r/1', 'x')], { batchId: 'x' })],
    ['a bad part number', batch([put('r/1', 'x')], { part: -1 })],
    ['no commit flag', batch([put('r/1', 'x')], { commit: undefined })],
    ['no ops', batch([])],
    ['a bad name', batch([put('../x', 'x')])],
    ['a bad version', batch([{ ...put('r/1', 'x'), expected: 'v1' }])],
    ['a missing version', batch([{ name: 'r/1', value: b64('x') }])],
    ['a value that is not base64', batch([{ name: 'r/1', expected: null, value: '*' }])],
    ['an empty value', batch([{ name: 'r/1', expected: null, value: '' }])],
    ['a name twice', batch([put('r/1', 'x'), put('r/1', 'y')])],
    ['too many ops', batch(Array.from({ length: BATCH_PART_MAX_OPS + 1 }, (_, n) => put(`r/${n}`, 'x')))],
  ])('answers 400 for %s', async (_what, body) => {
    const t = testWorker();
    const res = await t.request('POST', '/v1/refs/batch', t.addUser(1), body);
    expect([res.status, await res.json()]).toEqual([400, { error: 'invalid_request' }]);
  });

  it('answers 413 for a ref or a request that is too large', async () => {
    const t = testWorker();
    const token = t.addUser(1);
    const fits = await t.request('POST', '/v1/refs/batch', token, batch([{ ...put('r/1', ''), value: b64(new Uint8Array(REF_VALUE_MAX_BYTES)) }]));
    expect(fits.status).toBe(200);
    const ref = await t.request('POST', '/v1/refs/batch', token, batch([{ ...put('r/2', ''), value: b64(new Uint8Array(REF_VALUE_MAX_BYTES + 1)) }]));
    expect([ref.status, await ref.json()]).toEqual([413, { error: 'ref_too_large' }]);
    const request = await t.request('POST', '/v1/refs/batch', token, new Uint8Array(REQUEST_MAX_BYTES + 1));
    expect([request.status, await request.json()]).toEqual([413, { error: 'request_too_large' }]);
  });
});

describe('GET /v1/refs', () => {
  it('answers 400 for a sequence number that is none', async () => {
    const t = testWorker();
    const token = t.addUser(1);
    for (const since of ['-1', 'x', '1.5', '']) expect((await t.request('GET', `/v1/refs?since=${since}`, token)).status, since).toBe(400);
  });
});

describe('the keywrap', () => {
  it('is stored, replaced and deleted', async () => {
    const t = testWorker();
    const token = t.addUser(1);
    expect((await t.request('GET', '/v1/keywrap', token)).status).toBe(404);
    for (const text of ['one', 'two']) {
      expect((await t.request('PUT', '/v1/keywrap', token, bytes(text))).status).toBe(204);
      const res = await t.request('GET', '/v1/keywrap', token);
      expect([res.status, res.headers.get('Cache-Control'), await res.text()]).toEqual([200, 'no-store', text]);
    }
    expect((await t.request('DELETE', '/v1/keywrap', token)).status).toBe(204);
    expect((await t.request('DELETE', '/v1/keywrap', token)).status).toBe(204);
    expect((await t.request('GET', '/v1/keywrap', token)).status).toBe(404);
  });

  it('is at most 8 KiB and never empty', async () => {
    const t = testWorker();
    const token = t.addUser(1);
    expect((await t.request('PUT', '/v1/keywrap', token, new Uint8Array(KEYWRAP_MAX_BYTES))).status).toBe(204);
    expect((await t.request('PUT', '/v1/keywrap', token, new Uint8Array(KEYWRAP_MAX_BYTES + 1))).status).toBe(413);
    expect((await t.request('PUT', '/v1/keywrap', token, new Uint8Array(0))).status).toBe(400);
  });
});

describe('GET /v1/vault', () => {
  const lapse = { lapsedAt: NOW - 1, graceEndsAt: NOW + 1, deletesAt: NOW + 2 };

  it('says that no vault exists until its header is written', async () => {
    const t = testWorker();
    const token = t.addUser(1);
    const none = { exists: false, vaultRef: null, vaultId: null, usedBytes: 0, capBytes: FREE.storageBytesCap, machines: { used: 0, max: 2, mayWrite: true }, lapse: null };
    expect(await (await t.request('GET', '/v1/vault', token)).json()).toEqual(none);
    await t.request('PUT', '/v1/keywrap', token, bytes('k'));
    expect(await (await t.request('GET', '/v1/vault', token)).json()).toEqual({ ...none, vaultId: expect.any(String), machines: { used: 1, max: 2, mayWrite: true } });
  });

  it('gives the address, the storage, the machine places and the lapse dates', async () => {
    const t = testWorker();
    const token = t.addUser(1, { entitlement: { ...FREE, lapse } });
    await t.request('POST', '/v1/refs/batch', token, batch([put(HEADER, 'h')]));
    const { db } = t.storages.get('u-1')!;
    db.exec('UPDATE vault_meta SET object_bytes = 12345');
    db.exec(`DELETE FROM vault_machines`);
    const seat = db.prepare('INSERT INTO vault_machines (holder, device_id, since) VALUES (?, ?, ?)');
    seat.run('env-7', 'd-7', 1);
    seat.run('env-1', 'd-1', 2);
    seat.run('env-9', 'd-9', 3);
    const info = await (await t.request('GET', '/v1/vault', token)).json();
    expect(info).toEqual({
      exists: true,
      vaultRef: HOSTED_VAULT_BACKEND,
      vaultId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      usedBytes: 12345,
      capBytes: FREE.storageBytesCap,
      machines: { used: 3, max: 2, mayWrite: true },
      lapse,
    });
  });

  it('says when this machine has no place, and gives everybody one without a limit', async () => {
    const t = testWorker();
    const token = t.addUser(1);
    await t.request('GET', '/v1/vault', token);
    const { db } = t.storages.get('u-1')!;
    db.exec(`INSERT INTO vault_machines (holder, device_id, since) VALUES ('env-7', 'd-7', 1), ('env-8', 'd-8', 2)`);
    expect(await (await t.request('GET', '/v1/vault', token)).json()).toMatchObject({ machines: { used: 2, max: 2, mayWrite: false } });
    t.addUser(1, { entitlement: { ...FREE, vaultMaxMachines: null } });
    expect(await (await t.request('GET', '/v1/vault', token)).json()).toMatchObject({ machines: { used: 2, max: null, mayWrite: true } });
  });
});
