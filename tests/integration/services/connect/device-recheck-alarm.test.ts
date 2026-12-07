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

// A stub whose deviceStatus starts active and flips to revoked when its /revoke endpoint is hit —
// the "revoked without a push" case. verifyDevice keeps working so the socket opens normally.
const ACCOUNT_STUB = `
import { WorkerEntrypoint } from 'cloudflare:workers';
let revoked = false;
export class AccountRpc extends WorkerEntrypoint {
  async verifyDevice(token) {
    if (token === ${JSON.stringify(TOKEN)}) {
      return { ok: true, userId: 'u-idle', githubId: 1, deviceId: 'd-idle', entitlement: { plan: 'tester', maxDevices: null } };
    }
    return { ok: false, error: 'invalid_token' };
  }
  async deviceStatus(deviceId) {
    return { active: !(deviceId === 'd-idle' && revoked) };
  }
}
export default { fetch(req) { if (new URL(req.url).pathname === '/revoke') { revoked = true; return new Response('ok'); } return new Response('stub'); } };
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

async function openSocket(): Promise<Peer> {
  const res = (await mf.dispatchFetch(`${BASE}/v1/directory`, { headers: { Upgrade: 'websocket', Authorization: `Bearer ${TOKEN}` } } as never)) as unknown as Response & { webSocket: WebSocket | null };
  expect(res.status).toBe(101);
  return new Peer(res.webSocket as WebSocket);
}

const hello: Frame = {
  type: 'hello', protocol: 1, environmentId: '00000000-0000-4000-8000-000000000061',
  label: 'idle-machine', publicKeyHex: '61'.repeat(32), serverVersion: '0.72.0', linkProtocol: 1, endpoints: [],
};

describe('device re-check runs on the alarm timer (PAN-6231)', () => {
  it('closes an idle revoked socket with no frame sent, through the scheduled re-check', async () => {
    const peer = await openSocket();
    peer.send(hello); // the one app frame: registers the machine (re-check sees it active here)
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
});
