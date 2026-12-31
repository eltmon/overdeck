/** What the client of vault.overdeck.ai sends, to whom, and what it makes of the answers (PAN-4297 WI-5). */
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountRecord } from '../../../../../src/lib/account/store.js';
import { writeAccount } from '../../../../../src/lib/account/store.js';
import { storeForBackend } from '../../../../../src/lib/vault/open.js';
import { HostedVaultClient } from '../../../../../src/lib/vault/store/hosted-client.js';
import { HostedVaultStore } from '../../../../../src/lib/vault/store/hosted.js';
import { VaultOfflineError, type RefOp } from '../../../../../src/lib/vault/store/types.js';

const TOKEN = `odd_${'5'.repeat(64)}`;
const ID = 'a'.repeat(40);
const ACCOUNT: AccountRecord = {
  v: 1, baseUrl: 'https://account.overdeck.ai', accessToken: TOKEN, deviceId: 'd', label: 'l', githubLogin: 'x', githubId: 1, signedInAt: '2026-12-30T00:00:00.000Z',
};
const EMPTY_PAGE = { vaultId: null, reset: false, refs: [], more: false };

const servers: Server[] = [];
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-vault-client-'));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  rmSync(root, { recursive: true, force: true });
});

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const answer = (status: number, body: unknown = {}, headers: Record<string, string> = {}) => async () => new Response(JSON.stringify(body), { status, headers });
const client = (fetch: typeof globalThis.fetch, over: Partial<AccountRecord> = {}, env: NodeJS.ProcessEnv = {}) => new HostedVaultClient({ ...ACCOUNT, ...over }, env, fetch);
const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error('it did not fail'); }, (error: Error & { code?: string }) => error);

describe('where the device token goes', () => {
  it('to the fixed address, with the token in the header only', async () => {
    const fetch = vi.fn(answer(200, EMPTY_PAGE));
    await client(fetch as never).pull(0, null);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://vault.overdeck.ai/v1/refs?since=0');
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', headers: { Authorization: `Bearer ${TOKEN}` } });
  });

  it('never to the target of a redirect', async () => {
    const seen: Array<string | undefined> = [];
    const other = await serve((req, res) => { seen.push(req.headers.authorization); res.end('{}'); });
    const url = await serve((_req, res) => { res.writeHead(307, { Location: `${other}/v1/refs` }).end(); });
    expect(await failure(client(fetch, {}, { OVERDECK_VAULT_URL: url }).pull(0, null))).toBeInstanceOf(VaultOfflineError);
    expect(seen).toEqual([]);
  });

  it('not when the sign-in is at another account service', async () => {
    const fetch = vi.fn(answer(200, EMPTY_PAGE));
    const error = await failure(client(fetch as never, { baseUrl: 'https://account.example.com' }).pull(0, null));
    expect(error).toMatchObject({ code: 'signed-out', message: expect.stringContaining('https://account.example.com') });
    expect(fetch).not.toHaveBeenCalled();
    await client(fetch as never, { baseUrl: 'https://account.example.com' }, { OVERDECK_VAULT_URL: 'https://vault.example.com' }).pull(0, null);
    expect((fetch.mock.calls[0] as unknown as [string])[0]).toMatch(/^https:\/\/vault\.example\.com\//);
  });

  it.each(['http://vault.example.com', 'https://vault.example.com/path', 'nonsense'])('not to the address %s', async (url) => {
    const fetch = vi.fn(answer(200, EMPTY_PAGE));
    expect((await failure(client(fetch as never, {}, { OVERDECK_VAULT_URL: url }).pull(0, null))).message).toBe(`Invalid vault service URL: ${url}`);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['overdeck://evil.example', 'overdeck://vault.evil.example/vault', 'overdeck://vault/', 'overdeck://other'])('not to a host in the backend string %s', async (backend) => {
    const fetch = vi.fn(answer(200, EMPTY_PAGE));
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv('OVERDECK_HOME', root);
    await writeAccount(ACCOUNT);
    expect((await failure(storeForBackend(backend))).message).toBe('The only vault address on overdeck.ai is overdeck://vault.');
    expect(fetch).not.toHaveBeenCalled();
    expect(await storeForBackend('overdeck://vault')).toBeInstanceOf(HostedVaultStore);
    expect((fetch.mock.calls as unknown as Array<[string]>).map(([url]) => new URL(url).host)).toEqual(['vault.overdeck.ai']);
  });

  it('and never into an error', async () => {
    const fetch = async () => { throw new TypeError('fetch failed', { cause: new Error(`bad header Bearer ${TOKEN}`) }); };
    const error = await failure(client(fetch).pull(0, null));
    expect(error).toBeInstanceOf(VaultOfflineError);
    expect(error.message).toContain('[redacted]');
    expect(`${error.message} ${error.stack} ${String(error.cause)}`).not.toContain(TOKEN);
  });
});

describe('refusals and lost connections', () => {
  it.each([
    [401, { error: 'invalid_token' }, 'signed-out'],
    [401, { error: 'device_revoked' }, 'signed-out'],
    [403, { error: 'grant_expired' }, 'access-ended'],
    [403, { error: 'machine_limit', max: 2 }, 'machine-limit'],
    [507, { error: 'quota_exceeded', capBytes: 1024 ** 3, usedBytes: 1024 ** 3 }, 'quota'],
    [507, { error: 'ref_limit' }, 'ref-limit'],
    [413, { error: 'object_too_large' }, 'object-too-large'],
    [429, { error: 'request_budget' }, 'request-limit'],
  ])('%d %o is %s', async (status, body, code) => {
    const error = await failure(client(answer(status, body, { 'Retry-After': '7200' }) as never).putObject(ID, Buffer.from('x')));
    expect(error).toMatchObject({ name: 'VaultRefusedError', code });
    expect(error.message).not.toMatch(/undefined|NaN/);
    if (code === 'request-limit') expect(error.message).toContain('after 2 hours');
    if (code === 'quota') expect(error.message).toContain('1.00 GB of 1.00 GB');
  });

  it.each([[429, { error: 'rate_limited' }], [500, { error: 'internal_error' }], [503, { error: 'vault_closed' }], [502, 'a proxy']])('%d %o is offline', async (status, body) => {
    expect(await failure(client(answer(status, body) as never).pull(0, null))).toBeInstanceOf(VaultOfflineError);
  });

  it('a page of a hotel network is offline too', async () => {
    const fetch = async () => new Response('<html>Sign in to the Wi-Fi</html>');
    expect(await failure(client(fetch as never).pull(0, null))).toBeInstanceOf(VaultOfflineError);
  });

  it('any other answer is an error with its code', async () => {
    expect((await failure(client(answer(400, { error: 'invalid_request' }) as never).pull(0, null))).message).toBe('vault.overdeck.ai answered HTTP 400 (invalid_request)');
  });

  it.each([
    ['a request', 30_000, (client: HostedVaultClient) => client.pull(0, null)],
    ['a question with its own limit', 5000, (client: HostedVaultClient) => client.info(5000)],
  ])('gives up on a body that never ends, even when the abort does not reach it: %s', async (_name, limit, ask) => {
    vi.useFakeTimers();
    try {
      const stuck = (async () => ({ status: 200, headers: new Headers(), arrayBuffer: () => new Promise(() => undefined) })) as never;
      let outcome: unknown = 'pending';
      void ask(new HostedVaultClient(ACCOUNT, {}, stuck)).catch((error: unknown) => { outcome = error; });
      await vi.advanceTimersByTimeAsync(limit - 1);
      expect(outcome).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toBeInstanceOf(VaultOfflineError);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up on an answer that does not come, and gives a large upload more time', async () => {
    vi.useFakeTimers();
    const hang = ((_url: string, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted'))))) as never;
    const errors: Error[] = [];
    void failure(client(hang).pull(0, null)).then((error) => errors.push(error));
    void failure(client(hang).putObject(ID, new Uint8Array(20 * 1024 * 1024))).then((error) => errors.push(error));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(VaultOfflineError);
    await vi.advanceTimersByTimeAsync(20 * 16 * 1000);
    expect(errors).toHaveLength(2);
  });
});

describe('the store', () => {
  /** A store on an empty vault, with `handler` answering everything but the first pull. */
  const open = async (handler: (method: string, path: string, init: RequestInit) => Promise<Response> | Response) =>
    HostedVaultStore.open({
      root,
      account: ACCOUNT,
      env: {},
      fetch: (async (input: string, init: RequestInit) => {
        const { pathname } = new URL(input);
        return pathname === '/v1/refs' ? new Response(JSON.stringify(EMPTY_PAGE)) : handler(init.method!, pathname, init);
      }) as never,
    });

  it('sends four objects at a time and repeats an expired upload once', async () => {
    let running = 0;
    let most = 0;
    const tries = new Map<string, number>();
    const store = await open(async (_method, path) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setImmediate(resolve));
      running--;
      const count = (tries.get(path) ?? 0) + 1;
      tries.set(path, count);
      if (path.endsWith('00') && count === 1) return Response.json({ error: 'upload_expired' }, { status: 409 });
      return new Response('{}', { status: 201 });
    });
    const id = (n: number) => String(n).padStart(40, '0');
    await store.putObjects(Array.from({ length: 11 }, (_, n) => ({ id: id(n), bytes: Buffer.from('x') })));
    expect(most).toBe(4);
    expect([...tries.values()].reduce((a, b) => a + b)).toBe(12);

    const always = await open(() => Response.json({ error: 'upload_expired' }, { status: 409 }));
    await expect(always.putObjects([{ id: ID, bytes: Buffer.from('x') }])).rejects.toThrow(VaultOfflineError);
  });

  it('does not send what the service cannot take', async () => {
    const handler = vi.fn(() => new Response('{}'));
    const store = await open(handler);
    await expect(store.putObjects([{ id: ID, bytes: new Uint8Array(90 * 1024 * 1024 + 1) }])).rejects.toMatchObject({ code: 'object-too-large', message: expect.stringContaining('90.0 MB') });
    await expect(store.casRef('r/1', null, new Uint8Array(1.5 * 1024 * 1024 + 1))).rejects.toMatchObject({ code: 'object-too-large', message: expect.stringContaining('1.5 MB') });
    expect(handler).not.toHaveBeenCalled();
  });

  it('keeps every part of a batch below the size of a request and commits with the last', async () => {
    const parts: Array<{ size: number; part: number; commit: boolean; batchId: string; ops: number }> = [];
    const store = await open((_method, _path, init) => {
      const body = init.body as string;
      const { part, commit, batchId, ops } = JSON.parse(body) as { part: number; commit: boolean; batchId: string; ops: unknown[] };
      parts.push({ size: body.length, part, commit, batchId, ops: ops.length });
      return commit ? Response.json({ prevSeq: 0, seq: 10 }) : Response.json({}, { status: 202 });
    });
    const ops = Array.from({ length: 10 }, (_, n): RefOp => ({ name: `r/${n}`, expectedVersion: null, value: new Uint8Array(1024 * 1024) }));
    expect(await store.casRefs(ops)).toBe('ok');
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map((part) => part.part)).toEqual(parts.map((_, n) => n));
    expect(parts.map((part) => part.commit)).toEqual(parts.map((_, n) => n === parts.length - 1));
    expect(new Set(parts.map((part) => part.batchId)).size).toBe(1);
    expect(parts.reduce((sum, part) => sum + part.ops, 0)).toBe(10);
    for (const part of parts) expect(part.size).toBeLessThan(6 * 1024 * 1024);
  });

  it('refuses a ref name of the server that would leave the mirror', async () => {
    const page = { vaultId: 'v', reset: true, refs: [{ name: '../../key', seq: 1, value: 'eA==' }], more: false };
    const fetch = async () => Response.json(page);
    await expect(HostedVaultStore.open({ root, account: ACCOUNT, env: {}, fetch: fetch as never })).rejects.toThrow(/Invalid vault ref name/);
  });
});
