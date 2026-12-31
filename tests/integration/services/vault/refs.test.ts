/** Refs, keywrap and discovery on real workerd: the SQL and the byte types of Durable Objects (PAN-4297 WI-1). */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REF_VALUE_MAX_BYTES, type HostedRefOp, type HostedRefsPage } from '../../../../src/lib/vault/store/hosted-wire.ts';
import { startVaultWorker, type VaultWorker } from '../../../helpers/vault/vault-worker.ts';
import { b64, sha256 } from '../../../unit/services/vault/helpers.ts';

let worker: VaultWorker;
beforeAll(async () => {
  worker = await startVaultWorker();
}, 60_000);
afterAll(() => worker?.dispose());

const call = (token: string, method: string, path: string, body?: BodyInit) => fetch(worker.url + path, { method, body, headers: { Authorization: `Bearer ${token}` } });
const send = (token: string, ops: HostedRefOp[], over: { batchId?: string; part?: number; commit?: boolean } = {}) =>
  call(token, 'POST', '/v1/refs/batch', JSON.stringify({ batchId: randomUUID(), part: 0, commit: true, ops, ...over }));
const pull = async (token: string, query = '') => (await (await call(token, 'GET', `/v1/refs${query}`)).json()) as HostedRefsPage;

describe('the vault Worker on workerd', () => {
  it('commits a rotation of 3,000 refs in parts, or none of it', async () => {
    const token = await worker.setUser(1);
    const name = (n: number) => `r/${n}`;
    const parts = (value: (n: number) => string, expected: (n: number) => string | null): HostedRefOp[][] =>
      Array.from({ length: 6 }, (_, p) => Array.from({ length: 500 }, (_, i) => p * 500 + i).map((n) => ({ name: name(n), expected: expected(n), value: b64(value(n)) })));
    const rotate = async (groups: HostedRefOp[][]) => {
      const batchId = randomUUID();
      const statuses: number[] = [];
      for (const [part, ops] of groups.entries()) statuses.push((await send(token, ops, { batchId, part, commit: part === groups.length - 1 })).status);
      return statuses;
    };
    const all = async () => {
      const refs: HostedRefsPage['refs'] = [];
      let page = await pull(token);
      refs.push(...page.refs);
      while (page.more) {
        page = await pull(token, `?since=${refs.at(-1)!.seq}&vault=${page.vaultId}`);
        expect(page.reset).toBe(false);
        refs.push(...page.refs);
      }
      return refs;
    };
    const old = (n: number) => `old ${n}`;
    expect(await rotate(parts(old, () => null))).toEqual([202, 202, 202, 202, 202, 200]);

    const wrong = parts((n) => `new ${n}`, (n) => sha256(Buffer.from(n === 1234 ? 'other' : old(n))));
    expect((await rotate(wrong)).at(-1)).toBe(412);
    const before = await all();
    expect(before).toHaveLength(3000);
    expect(before.every((ref) => Buffer.from(ref.value, 'base64').toString().startsWith('old '))).toBe(true);

    expect((await rotate(parts((n) => `new ${n}`, (n) => sha256(Buffer.from(old(n)))))).at(-1)).toBe(200);
    const after = await all();
    expect(after).toHaveLength(3000);
    expect(after.every((ref) => Buffer.from(ref.value, 'base64').toString().startsWith('new '))).toBe(true);
  });

  it('keeps the largest ref and the keywrap byte for byte, for their own account only', async () => {
    const [mine, other] = [await worker.setUser(2), await worker.setUser(3)];
    const value = Uint8Array.from({ length: REF_VALUE_MAX_BYTES }, (_, i) => (i * 7) & 0xff);
    expect((await send(mine, [{ name: 'h/header', expected: null, value: b64(value) }])).status).toBe(200);
    expect((await call(mine, 'PUT', '/v1/keywrap', value.slice(0, 300))).status).toBe(204);

    const page = await pull(mine);
    expect(sha256(Buffer.from(page.refs[0]!.value, 'base64'))).toBe(sha256(value));
    expect(new Uint8Array(await (await call(mine, 'GET', '/v1/keywrap')).arrayBuffer())).toEqual(value.slice(0, 300));
    expect(await (await call(mine, 'GET', '/v1/vault')).json()).toMatchObject({ exists: true, vaultId: page.vaultId });

    expect(await pull(other, `?vault=${page.vaultId}`)).toMatchObject({ vaultId: null, refs: [] });
    expect((await call(other, 'GET', '/v1/keywrap')).status).toBe(404);
    expect(await (await call(other, 'GET', '/v1/vault')).json()).toMatchObject({ exists: false });
  });
});
