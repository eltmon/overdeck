/**
 * PAN-6231: the device re-check must run on the alarm timer, not only when a socket sends a frame.
 *
 * The keepalive a directory socket sends is an auto-answered `ping` (directory.ts
 * setWebSocketAutoResponse) that never reaches webSocketMessage, so before this fix an idle socket
 * whose revocation push was missed was never re-checked and kept its directory membership. This runs
 * the connect Worker on real workerd with a positive DEVICE_RECHECK_MS and a stub whose deviceStatus
 * can be flipped to revoked at runtime, registers a device, flips it to revoked without sending any
 * frame, and asserts the alarm closes the socket on its own.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const ROOT = resolve(import.meta.dirname, '../../../..');
const SERVICE_DIR = join(ROOT, 'services/connect');
const serviceRequire = createRequire(join(SERVICE_DIR, 'package.json'));
type MiniflareModule = typeof import('../../../../services/connect/node_modules/miniflare');
const { Miniflare } = serviceRequire('miniflare') as MiniflareModule;
type Miniflare = InstanceType<MiniflareModule['Miniflare']>;

const BASE = 'https://connect.test';
const RECHECK_MS = 150;
const TOKEN = 'odd_' + 'a'.repeat(63) + '1'; // → device d-idle, account u-idle
const TOKEN_ROT = 'odd_' + 'a'.repeat(63) + '2'; // → device d-rot, same account

// A stub whose deviceStatus starts active and can be flipped per device at runtime: /revoke marks
// d-idle revoked (the missed-push case), /rotate makes d-rot report a different current token hash
// (an in-place token rotation). verifyDevice keeps working so each socket opens normally, and
// deviceStatus returns the device's current token hash (the same sha256-hex connect computes).
const ACCOUNT_STUB = `
import { WorkerEntrypoint } from 'cloudflare:workers';
let revoked = false;
let rotated = false;
const hashes = {};
async function sha256Hex(s) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  let h = ''; for (const b of d) h += b.toString(16).padStart(2, '0'); return h;
}
export class AccountRpc extends WorkerEntrypoint {
  async verifyDevice(token) {
    if (token === ${JSON.stringify(TOKEN)}) { hashes['d-idle'] = await sha256Hex(token); return { ok: true, userId: 'u-idle', githubId: 1, deviceId: 'd-idle', entitlement: { plan: 'tester', maxDevices: null } }; }
    if (token === ${JSON.stringify(TOKEN_ROT)}) { hashes['d-rot'] = await sha256Hex(token); return { ok: true, userId: 'u-idle', githubId: 1, deviceId: 'd-rot', entitlement: { plan: 'tester', maxDevices: null } }; }
    return { ok: false, error: 'invalid_token' };
  }
  async deviceStatus(deviceId) {
    if (deviceId === 'd-idle') return revoked ? { active: false, reason: 'device_revoked' } : { active: true, tokenHash: hashes['d-idle'] };
    if (deviceId === 'd-rot') return { active: true, tokenHash: rotated ? 'rotated-' + hashes['d-rot'] : hashes['d-rot'] };
    return { active: true };
  }
}
export default { fetch(req) { const p = new URL(req.url).pathname; if (p === '/revoke') { revoked = true; return new Response('ok'); } if (p === '/rotate') { rotated = true; return new Response('ok'); } return new Response('stub'); } };
`;

let mf: Miniflare;
let tmp: string;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'overdeck-connect-recheck-'));
  const wrangler = join(SERVICE_DIR, 'node_modules/wrangler/bin/wrangler.js');
  await execFileAsync(wrangler, ['deploy', '--dry-run', '--outdir', tmp], {
    cwd: SERVICE_DIR,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    maxBuffer: 16 * 1024 * 1024,
  });
  const bundle = await readFile(join(tmp, 'index.js'), 'utf8');
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'overdeck-connect',
          compatibilityDate: '2026-09-01',
          manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents: bundle } } },
          env: {
            DIRECTORY: { type: 'durable-object', worker: 'overdeck-connect', exportName: 'AccountDirectory' },
            ACCOUNT: { type: 'worker', worker: 'account-stub', exportName: 'AccountRpc' },
            PUBLIC_BASE_URL: { type: 'text', value: BASE },
            STUN_URLS: { type: 'text', value: 'stun:stun.cloudflare.com:3478' },
            DEVICE_RECHECK_MS: { type: 'text', value: String(RECHECK_MS) },
          },
          exports: { AccountDirectory: { type: 'durable-object', storage: 'sqlite' } },
        },
        dev: { outboundService: { type: 'fetcher', handler: async () => new Response('no outbound', { status: 599 }) } },
      },
      {
        config: {
          name: 'account-stub',
          compatibilityDate: '2026-09-01',
          manifest: { mainModule: 'stub.js', modules: { 'stub.js': { type: 'esm', contents: ACCOUNT_STUB } } },
        },
      },
    ],
  });
  await mf.ready;
}, 180_000);

afterAll(async () => {
  await mf?.dispose();
  if (tmp) await rm(tmp, { recursive: true, force: true });
}, 60_000);

type Frame = Record<string, unknown>;

class Peer {
  readonly frames: Frame[] = [];
  closed: { code: number; reason: string } | null = null;
  private wake: Array<() => void> = [];
  constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (e) => { try { this.frames.push(JSON.parse(String((e as MessageEvent).data)) as Frame); } catch { /* auto-response pong */ } this.notify(); });
    ws.addEventListener('close', (e) => { this.closed = { code: (e as CloseEvent).code, reason: (e as CloseEvent).reason }; this.notify(); });
    ws.accept();
  }
  private notify(): void { const w = this.wake; this.wake = []; for (const r of w) r(); }
  private until(done: () => boolean): Promise<void> { return (async () => { while (!done()) await new Promise<void>((r) => this.wake.push(r)); })(); }
  send(frame: Frame): void { this.ws.send(JSON.stringify(frame)); }
  async waitFor(type: string): Promise<Frame> { await this.until(() => this.frames.some((f) => f['type'] === type) || this.closed !== null); const f = this.frames.find((x) => x['type'] === type); if (!f) throw new Error(`closed before ${type}: ${JSON.stringify(this.closed)}`); return f; }
  async waitClose(): Promise<{ code: number; reason: string }> { await this.until(() => this.closed !== null); return this.closed as { code: number; reason: string }; }
}

async function openSocket(token: string): Promise<Peer> {
  const res = (await mf.dispatchFetch(`${BASE}/v1/directory`, { headers: { Upgrade: 'websocket', Authorization: `Bearer ${token}` } } as never)) as unknown as Response & { webSocket: WebSocket | null };
  expect(res.status).toBe(101);
  return new Peer(res.webSocket as WebSocket);
}

const hello = (n: number): Frame => ({
  type: 'hello', protocol: 1, environmentId: `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`,
  label: `machine-${n}`, publicKeyHex: n.toString(16).padStart(2, '0').repeat(32), serverVersion: '0.72.0', linkProtocol: 1, endpoints: [],
});

describe('device re-check runs on the alarm timer (PAN-6231)', () => {
  it('closes an idle revoked socket with no frame sent, through the scheduled re-check', async () => {
    const peer = await openSocket(TOKEN);
    peer.send(hello(0x61)); // the one app frame: registers the machine (re-check sees it active here)
    await peer.waitFor('welcome');
    expect(peer.closed).toBeNull();

    // Revoke the device at the account service WITHOUT pushing a revocation to the directory DO.
    const stub = await mf.getWorker('account-stub');
    expect((await stub.fetch('https://account-stub/revoke', { method: 'POST' })).status).toBe(200);

    // Send nothing more — no app frame, no ping. The only thing that can close the socket now is the
    // alarm-driven re-check. Before the fix this never fired for an idle socket and the assertion
    // below would time out.
    expect(await peer.waitClose()).toEqual({ code: 4001, reason: 'device revoked' });
  }, 60_000);

  it('closes a socket whose token was rotated away, through the scheduled re-check (PAN-6231)', async () => {
    const peer = await openSocket(TOKEN_ROT);
    peer.send(hello(0x62));
    await peer.waitFor('welcome');
    expect(peer.closed).toBeNull();

    // Rotate the device token at the account service (same device id, new token hash) — no push.
    const stub = await mf.getWorker('account-stub');
    expect((await stub.fetch('https://account-stub/rotate', { method: 'POST' })).status).toBe(200);

    // The socket authenticated with the old token; the re-check sees the account's new token hash and
    // closes it, with no frame sent. This exercises the full path: the token hash is forwarded in the
    // identity header, stored on the attachment, and compared in the re-check.
    expect(await peer.waitClose()).toEqual({ code: 4001, reason: 'device revoked' });
  }, 60_000);
});
