/** The storage cap and the object routes on real workerd and R2 (PAN-4297 WI-2). */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FREE_ENTITLEMENT, startVaultWorker, type VaultWorker } from '../../../helpers/vault/vault-worker.ts';

const KIB = 1024;
const id = (n: number) => createHash('sha256').update(String(n)).digest('hex').slice(0, 40);

let worker: VaultWorker;
beforeAll(async () => {
  worker = await startVaultWorker();
}, 60_000);
afterAll(() => worker?.dispose());

const call = (token: string, method: string, path: string, init: RequestInit = {}) => fetch(worker.url + path, { ...init, method, headers: { Authorization: `Bearer ${token}` } });
const put = (token: string, n: number, body: Uint8Array) => call(token, 'PUT', `/v1/objects/${id(n)}`, { body: body as BodyInit });
const inBucket = async (prefix: string) => (await (await worker.mf.getR2Bucket('BUCKET', 'overdeck-vault')).list({ prefix })).objects;

describe('objects on workerd', { timeout: 30_000 }, () => {
  it('parallel uploads fill a small vault to its cap and never past it', async () => {
    const cap = 100 * KIB;
    const token = await worker.setUser(1, { entitlement: { ...FREE_ENTITLEMENT, storageBytesCap: cap } });
    const answers = await Promise.all(Array.from({ length: 24 }, (_, n) => put(token, n, new Uint8Array(12 * KIB).fill(n + 1))));
    const stored = answers.flatMap((res, n) => (res.status === 201 ? [n] : []));
    expect(stored).toHaveLength(8);
    for (const res of answers.filter((answer) => answer.status !== 201)) {
      expect(res.status).toBe(507);
      expect(await res.json()).toMatchObject({ error: 'quota_exceeded', capBytes: cap });
    }

    const objects = await inBucket('u-1/');
    const { usedBytes } = (await (await call(token, 'GET', '/v1/vault')).json()) as { usedBytes: number };
    expect(objects.reduce((sum, object) => sum + object.size, 0)).toBe(usedBytes);
    expect(usedBytes).toBe(96 * KIB);

    const again = await put(token, stored[0]!, new Uint8Array(12 * KIB).fill(stored[0]! + 1));
    expect(again.status, 'a stored object needs no room').toBe(200);
    for (const n of stored) {
      const got = await call(token, 'GET', `/v1/objects/${id(n)}`);
      expect(new Uint8Array(await got.arrayBuffer())).toEqual(new Uint8Array(12 * KIB).fill(n + 1));
    }
    const other = await worker.setUser(2);
    expect((await call(other, 'GET', `/v1/objects/${id(stored[0]!)}`)).status).toBe(404);
  });

  it('streams a large object, answers HEAD with its length and refuses a body without one', async () => {
    const token = await worker.setUser(3);
    const large = Uint8Array.from({ length: 20 * KIB * KIB }, (_, i) => (i * 31) & 0xff);
    expect((await put(token, 1, large)).status).toBe(201);
    const head = await call(token, 'HEAD', `/v1/objects/${id(1)}`);
    expect([head.status, head.headers.get('Content-Length')]).toEqual([200, String(large.length)]);
    const got = await call(token, 'GET', `/v1/objects/${id(1)}`);
    expect(got.headers.get('Content-Length')).toBe(String(large.length));
    expect(Buffer.from(await got.arrayBuffer()).equals(large)).toBe(true);

    const chunked = await call(token, 'PUT', `/v1/objects/${id(2)}`, { body: new Response('x').body, duplex: 'half' } as RequestInit);
    expect([chunked.status, await chunked.json()]).toEqual([411, { error: 'length_required' }]);
    expect(await inBucket('u-3/')).toHaveLength(1);
  });

  it('refuses a third machine and takes it once a device was removed', async () => {
    const same = { userId: 'u-4' };
    const tokens = [await worker.setUser(4, same), await worker.setUser(5, same), await worker.setUser(6, same)];
    expect((await put(tokens[0]!, 1, new Uint8Array(10))).status).toBe(201);
    expect((await put(tokens[1]!, 2, new Uint8Array(10))).status).toBe(201);
    const refused = await put(tokens[2]!, 3, new Uint8Array(10));
    expect([refused.status, await refused.json()]).toEqual([403, { error: 'machine_limit', max: 2 }]);
    await worker.removeDevice('d-4');
    expect((await put(tokens[2]!, 3, new Uint8Array(10))).status).toBe(201);
  });
});
