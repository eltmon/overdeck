/** Account deletion through the `VaultRpc` entrypoint on real workerd and R2 (PAN-4297 WI-3). */
import { request } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eventually } from '../../../helpers/eventually.ts';
import { startVaultWorker, type VaultWorker } from '../../../helpers/vault/vault-worker.ts';

const DELETED = { status: 200, body: '{"deleted":true}' };
const objectPath = (n: number) => `/v1/objects/${n.toString(16).padStart(40, '0')}`;

let worker: VaultWorker;
beforeAll(async () => {
  worker = await startVaultWorker();
}, 60_000);
afterAll(() => worker?.dispose());

const call = (token: string, method: string, path: string, body?: BodyInit) => fetch(worker.url + path, { method, headers: { Authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body }) });
const inBucket = async (prefix: string) => (await (await worker.mf.getR2Bucket('BUCKET', 'overdeck-vault')).list({ prefix })).objects.map((object) => object.key);
const usedBytes = async (token: string) => ((await (await call(token, 'GET', '/v1/vault')).json()) as { usedBytes: number }).usedBytes;

describe('deleteAccountData on workerd', () => {
  it('empties R2 and the vault of one account only, closes it and can be repeated', async () => {
    const token = await worker.setUser(1);
    const other = await worker.setUser(10);
    for (const user of [token, other]) {
      expect((await call(user, 'PUT', objectPath(1), 'encrypted')).status).toBe(201);
      expect((await call(user, 'PUT', '/v1/keywrap', 'wrapped')).status).toBe(204);
    }
    expect(await inBucket('u-1/')).toHaveLength(1);

    expect(await worker.deleteAccount('u-1')).toEqual(DELETED);
    expect(await inBucket('u-1/')).toEqual([]);
    expect(await worker.deleteAccount('u-1')).toEqual(DELETED);
    for (const [method, path] of [['GET', '/v1/vault'], ['GET', objectPath(1)], ['GET', '/v1/keywrap'], ['PUT', objectPath(2)]] as const) {
      const res = await call(token, method, path, method === 'PUT' ? 'x' : undefined);
      expect([res.status, await res.json()], `${method} ${path}`).toEqual([503, { error: 'vault_closed' }]);
    }
    expect((await call(other, 'GET', objectPath(1))).status).toBe(200);
  });

  it('refuses the commit of an upload that was running, and leaves nothing of it in R2', { timeout: 30_000 }, async () => {
    const token = await worker.setUser(2);
    const size = 64 * 1024;
    const { hostname, port } = new URL(worker.url);
    const upload = request({ hostname, port, method: 'PUT', path: objectPath(1), headers: { Authorization: `Bearer ${token}`, 'Content-Length': size } });
    const answer = new Promise<number | undefined>((resolve, reject) => upload.on('response', (res) => resolve(res.resume().statusCode)).on('error', reject));
    upload.write(Buffer.alloc(size / 2, 1));
    await eventually(async () => expect(await usedBytes(token)).toBe(size));

    expect(await worker.deleteAccount('u-2')).toEqual(DELETED);
    upload.end(Buffer.alloc(size / 2, 2));
    expect(await answer).toBe(409);
    expect(await inBucket('u-2/')).toEqual([]);
  });

  it('answers for an account without a vault', async () => {
    expect(await worker.deleteAccount('u-3')).toEqual(DELETED);
  });
});
