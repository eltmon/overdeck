/** Encrypted objects: reserve, store, commit, and what a vault counts (PAN-4297 WI-2). */
import { describe, expect, it } from 'vitest';
import { OBJECT_MAX_BYTES, OBJECT_MIN_CHARGE_BYTES, UPLOAD_TTL_MS } from '../../../../src/lib/vault/store/hosted-wire.ts';
import { FREE, bytes, tokenFor, testWorker } from './helpers.ts';

const KIB = 1024;
const id = (n: number) => n.toString(16).padStart(40, '0');
const path = (n: number) => `/v1/objects/${id(n)}`;
const blob = (size: number, fill = 7) => new Uint8Array(size).fill(fill);

function setup(capBytes = FREE.storageBytesCap) {
  const t = testWorker();
  const token = t.addUser(1, { entitlement: { ...FREE, storageBytesCap: capBytes } });
  const put = (n: number, body: Uint8Array) => t.request('PUT', path(n), token, body);
  const used = async () => ((await (await t.request('GET', '/v1/vault', token)).json()) as { usedBytes: number }).usedBytes;
  /** Holds the next uploads in R2 until the returned function is called. */
  const hold = () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    t.files.beforePut = () => gate;
    return () => {
      t.files.beforePut = async () => {};
      release();
    };
  };
  const untilPuts = async (count: number) => {
    while (t.files.calls.filter((call) => call.startsWith('put')).length < count) await new Promise((resolve) => setImmediate(resolve));
  };
  return { ...t, token, put, used, hold, untilPuts };
}

describe('objects', () => {
  it('are stored once and come back byte for byte, only to their own account', async () => {
    const t = setup();
    expect((await t.request('GET', path(1), t.token)).status).toBe(404);
    expect((await t.request('HEAD', path(1), t.token)).status).toBe(404);
    expect((await t.put(1, bytes('encrypted'))).status).toBe(201);

    const got = await t.request('GET', path(1), t.token);
    expect([got.status, got.headers.get('Content-Length'), await got.text()]).toEqual([200, '9', 'encrypted']);
    const head = await t.request('HEAD', path(1), t.token);
    expect([head.status, head.headers.get('Content-Length'), await head.text()]).toEqual([200, '9', '']);

    const other = t.addUser(2);
    expect((await t.request('GET', path(1), other)).status).toBe(404);
    expect((await t.request('HEAD', path(1), other)).status).toBe(404);
    expect([...t.files.objects.keys()]).toEqual([expect.stringMatching(new RegExp(`^u-1/${id(1)}/[0-9a-f-]{36}$`))]);
  });

  it('that exist already are answered without another upload', async () => {
    const t = setup();
    await t.put(1, bytes('first'));
    expect((await t.put(1, bytes('second'))).status).toBe(200);
    expect(t.files.calls.filter((call) => call.startsWith('put'))).toHaveLength(1);
    expect(await (await t.request('GET', path(1), t.token)).text()).toBe('first');
  });

  it('the first commit of an id wins and the other upload deletes only its own key', async () => {
    const t = setup();
    const release = t.hold();
    const both = [t.put(1, bytes('same')), t.put(1, bytes('same'))];
    await t.untilPuts(2);
    release();
    expect((await Promise.all(both)).map((res) => res.status).sort()).toEqual([200, 201]);
    expect(t.files.objects.size).toBe(1);
    expect(await (await t.request('GET', path(1), t.token)).text()).toBe('same');
    expect(await t.used()).toBe(OBJECT_MIN_CHARGE_BYTES);
  });

  it('need a length between 1 byte and 90 MiB, and a valid id', async () => {
    const t = setup();
    const answer = async (length: string | null, name = path(1)) => {
      const req = new Request(`https://vault.test${name}`, { method: 'PUT', headers: { Authorization: `Bearer ${tokenFor(1)}`, ...(length === null ? {} : { 'Content-Length': length }) }, body: 'x' });
      const res = await (await import('../../../../services/vault/src/routes.ts')).handle(req, t.env);
      return [res.status, await res.json()];
    };
    expect(await answer(null)).toEqual([411, { error: 'length_required' }]);
    expect(await answer('0')).toEqual([400, { error: 'invalid_request' }]);
    expect(await answer('-5')).toEqual([400, { error: 'invalid_request' }]);
    expect(await answer(String(OBJECT_MAX_BYTES + 1))).toEqual([413, { error: 'object_too_large' }]);
    expect(await answer('1', '/v1/objects/keywrap')).toEqual([400, { error: 'invalid_request' }]);
    expect(t.files.calls).toEqual([]);
  });
});

describe('storage', () => {
  it('counts an object with its size, but with at least 8 KiB', async () => {
    const t = setup();
    await t.put(1, blob(1));
    expect(await t.used()).toBe(8 * KIB);
    await t.put(2, blob(20 * KIB));
    expect(await t.used()).toBe(28 * KIB);
  });

  it('gives the last room to one of two parallel uploads', async () => {
    const t = setup(30 * KIB);
    await t.put(1, blob(10 * KIB));
    const release = t.hold();
    const both = [t.put(2, blob(15 * KIB)), t.put(3, blob(15 * KIB))];
    await t.untilPuts(2 /* the first object and one of the two */);
    const refused = await Promise.race(both);
    expect([refused.status, await refused.json()]).toEqual([507, { error: 'quota_exceeded', capBytes: 30 * KIB, usedBytes: 25 * KIB }]);
    release();
    expect((await Promise.all(both)).map((res) => res.status).sort()).toEqual([201, 507]);
    expect([...t.files.objects.values()].reduce((sum, value) => sum + value.length, 0)).toBe(25 * KIB);
  });

  it('at the cap answers 200 for a stored object, and reads and refs go on', async () => {
    const t = setup(16 * KIB);
    await t.put(1, blob(16 * KIB));
    expect((await t.put(2, blob(1))).status).toBe(507);
    expect((await t.put(1, blob(16 * KIB))).status).toBe(200);
    expect((await t.request('GET', path(1), t.token)).status).toBe(200);
    const batch = { batchId: '11111111-1111-4111-8111-111111111111', part: 0, commit: true, ops: [{ name: 'r/1', expected: null, value: 'eA==' }] };
    expect((await t.request('POST', '/v1/refs/batch', t.token, batch)).status).toBe(200);
    expect(t.files.objects.size).toBe(1);
  });

  it('keeps what is there after the cap went down', async () => {
    const t = setup(16 * KIB);
    await t.put(1, blob(16 * KIB));
    t.addUser(1, { entitlement: { ...FREE, storageBytesCap: 8 * KIB } });
    expect((await t.put(2, blob(1))).status).toBe(507);
    expect((await t.request('GET', path(1), t.token)).status).toBe(200);
    expect(await t.used()).toBe(16 * KIB);
  });
});

describe('an upload that does not commit', () => {
  it('is released after an hour by the alarm, which deletes its key', async () => {
    const t = setup(16 * KIB);
    const release = t.hold();
    const upload = t.put(1, blob(16 * KIB));
    await t.untilPuts(1);
    const key = t.files.calls[0]!.slice('put '.length);
    t.files.objects.set(key, blob(16 * KIB));
    expect(await t.used()).toBe(16 * KIB);
    expect(t.storages.get('u-1')!.alarmAt).toBe(t.deps.now() + UPLOAD_TTL_MS);

    t.deps.advance(UPLOAD_TTL_MS - 1);
    await t.alarm('u-1');
    expect(t.files.objects.has(key), 'not a moment earlier').toBe(true);
    t.deps.advance(1);
    await t.alarm('u-1');
    expect(t.files.objects.has(key)).toBe(false);
    expect(await t.used()).toBe(0);

    release();
    const late = await upload;
    expect([late.status, await late.json()]).toEqual([409, { error: 'upload_expired' }]);
    expect(t.files.objects.size, 'the late upload deletes its own key').toBe(0);
    expect((await t.request('GET', path(1), t.token)).status).toBe(404);
  });

  it('cannot commit after its hour even when the alarm is late', async () => {
    const t = setup();
    const release = t.hold();
    const upload = t.put(1, bytes('x'));
    await t.untilPuts(1);
    t.deps.advance(UPLOAD_TTL_MS);
    release();
    expect((await upload).status).toBe(409);
    expect(t.files.objects.size).toBe(0);
  });

  it('keeps its reservation when R2 cannot delete, and the alarm tries again', async () => {
    const t = setup();
    const release = t.hold();
    const upload = t.put(1, bytes('x'));
    await t.untilPuts(1);
    t.deps.advance(UPLOAD_TTL_MS);
    const { delete: remove } = t.files.bucket;
    t.files.bucket.delete = async () => {
      throw new Error('R2 is down');
    };
    await t.alarm('u-1').catch(() => {});
    expect(await t.used()).toBe(OBJECT_MIN_CHARGE_BYTES);
    t.files.bucket.delete = remove;
    await t.alarm('u-1');
    expect(await t.used()).toBe(0);
    release();
    await upload;
  });

  it('gives its room back at once when R2 refuses it', async () => {
    const t = setup(8 * KIB);
    t.files.beforePut = async () => {
      throw new Error('R2 is down');
    };
    expect((await t.put(1, bytes('x'))).status).toBe(500);
    t.files.beforePut = async () => {};
    expect((await t.put(1, bytes('x'))).status).toBe(201);
  });
});
