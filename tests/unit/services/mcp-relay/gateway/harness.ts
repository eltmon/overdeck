// PAN-6243: shared fakes for the gateway route tests. A handler runs behind a
// plain loopback http.Server (TLS is the dispatcher's job, tested elsewhere),
// with real flows, limits and seal and fake tunnels, machine and identity.

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type {
  ClientAddress,
  GatewayDeps,
  GatewayHandler,
  GatewayIdentity,
  GatewayRequest,
  GatewayTunnels,
  IdentityClient,
  IdTokenSigner,
  MachineFetch,
  MachineRequest,
  NoteFields,
} from '../../../../../services/mcp-relay/src/gateway/context.ts';
import { createFlowStore } from '../../../../../services/mcp-relay/src/gateway/flows.ts';
import { type BucketRule, createGatewayLimits } from '../../../../../services/mcp-relay/src/gateway/limits.ts';
import type { Scheduler } from '../../../../../services/mcp-relay/src/tunnels.ts';
import type { SharedDeclaration } from '../../../../../packages/contracts/src/mcp-relay.ts';

export const ORIGIN = 'https://mcp.overdeck.ai';
export const HOST_LABEL = 'abcdefghijk2';
export const HOSTNAME = `${HOST_LABEL}.mcp.overdeck.ai`;
export const CLIENT: ClientAddress = { ip: '203.0.113.9', port: 40_001 };
export const IDENTITY: GatewayIdentity = { userId: 'user-1', githubLogin: 'tester', email: 'tester@example.test' };

export const randomHex = (bytes: number): string => randomBytes(bytes).toString('hex');

export function fakeScheduler(): Scheduler & { advance(ms: number): void } {
  let now = Date.UTC(2026, 11, 7, 12, 0, 0);
  return {
    setTimeout: () => undefined,
    clearTimeout: () => {},
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

/** A clock whose timers run: advance() runs each due callback at its own due time. */
export function timedScheduler(): Scheduler & { advance(ms: number): void; pending(): number } {
  let now = Date.UTC(2026, 11, 7, 12, 0, 0);
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
    now: () => now,
    pending: () => timers.size,
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const [due] = [...timers].filter(([, timer]) => timer.at <= end).sort(([, a], [, b]) => a.at - b.at);
        if (due === undefined) break;
        const [id, timer] = due;
        timers.delete(id);
        now = timer.at;
        timer.fn();
      }
      now = end;
    },
  };
}

export class FakeTunnels implements GatewayTunnels {
  readonly entries = new Map<string, { userId: string; shared: SharedDeclaration | null }>();
  set(hostname: string, userId: string, shared: SharedDeclaration | null): this {
    this.entries.set(hostname, { userId, shared });
    return this;
  }
  tunnelFor(hostname: string) {
    return this.entries.get(hostname) ?? null;
  }
  sharedTunnelsFor(userId: string) {
    return [...this.entries]
      .filter(([, t]) => t.userId === userId && t.shared !== null)
      .map(([hostname, t]) => ({ hostname, label: t.shared!.label }));
  }
}

export interface MachineCall {
  hostname: string;
  client: ClientAddress;
  request: MachineRequest;
  body: string;
}

export type MachineAnswer =
  | { status: number; headers?: http.IncomingHttpHeaders; body?: string | Readable }
  | { fail: 'no_tunnel' | 'busy' | 'unreachable' };

export function fakeMachine(answer: (call: MachineCall) => MachineAnswer | Promise<MachineAnswer>): MachineFetch & {
  calls: MachineCall[];
  released: number;
} {
  const fn = (async (hostname: string, client: ClientAddress, request: MachineRequest) => {
    let body = '';
    if (Buffer.isBuffer(request.body)) body = request.body.toString('utf8');
    else if (request.body !== undefined) {
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of request.body) chunks.push(chunk as Buffer);
      } catch {
        // Like the real machine fetch: a request body that fails makes the fetch unreachable.
        return { ok: false, reason: 'unreachable' };
      }
      body = Buffer.concat(chunks).toString('utf8');
    }
    const call = { hostname, client, request, body };
    fn.calls.push(call);
    const result = await answer(call);
    if ('fail' in result) return { ok: false, reason: result.fail };
    const stream = typeof result.body === 'object' ? result.body : Readable.from([Buffer.from(result.body ?? '')]);
    let released = false;
    return {
      ok: true,
      status: result.status,
      headers: result.headers ?? {},
      body: stream,
      release() {
        if (released) return;
        released = true;
        fn.released += 1;
        stream.destroy();
      },
    };
  }) as MachineFetch & { calls: MachineCall[]; released: number };
  fn.calls = [];
  fn.released = 0;
  return fn;
}

export function fakeIdentity(result: Awaited<ReturnType<IdentityClient['redeem']>> = { ok: true, identity: IDENTITY }): IdentityClient & {
  redeemed: Array<{ code: string; verifier: string }>;
} {
  const client = {
    redeemed: [] as Array<{ code: string; verifier: string }>,
    startUrl: (flowId: string, challenge: string) => `https://account.example.test/auth/mcp-gateway?state=${flowId}&code_challenge=${challenge}`,
    redeem: async (code: string, verifier: string) => {
      client.redeemed.push({ code, verifier });
      return result;
    },
  };
  return client;
}

export function fakeIdToken(): IdTokenSigner & { signed: Array<Record<string, unknown>> } {
  const signer = {
    signed: [] as Array<Record<string, unknown>>,
    jwks: () => ({ keys: [{ kty: 'EC', kid: 'test-kid' }] }),
    sign: (claims: Record<string, unknown>) => {
      signer.signed.push(claims);
      return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
    },
  };
  return signer;
}

export function makeDeps(overrides: Partial<GatewayDeps> & { limitOverrides?: Partial<Record<string, BucketRule>> } = {}): GatewayDeps {
  const scheduler = overrides.scheduler ?? fakeScheduler();
  const { limitOverrides, ...rest } = overrides;
  return {
    hostname: 'mcp.overdeck.ai',
    origin: ORIGIN,
    key: new Uint8Array(randomBytes(32)),
    tunnels: new FakeTunnels().set(HOSTNAME, IDENTITY.userId, { label: 'Desk' }),
    machine: fakeMachine(() => ({ fail: 'unreachable' })),
    flows: createFlowStore({ scheduler, randomHex }),
    limits: createGatewayLimits({ scheduler, overrides: limitOverrides }),
    identity: fakeIdentity(),
    idToken: fakeIdToken(),
    reviewLogin: null,
    openaiChallenge: null,
    scheduler,
    randomHex,
    ...rest,
  };
}

export interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface HandlerServer {
  notes: NoteFields[];
  request(method: string, path: string, opts?: { headers?: Record<string, string>; body?: string | Buffer }): Promise<Answer>;
  close(): Promise<void>;
}

/** Serves every request with `handler`; a router is a handler that dispatches on `r.path`. */
export async function serveHandler(deps: GatewayDeps, handler: GatewayHandler): Promise<HandlerServer> {
  const notes: NoteFields[] = [];
  const server = http.createServer((req, res) => {
    const raw = req.url ?? '/';
    const q = raw.indexOf('?');
    const path = q === -1 ? raw : raw.slice(0, q);
    const r: GatewayRequest = { req, res, url: new URL(raw, deps.origin), path, client: CLIENT, deps, note: (fields) => notes.push(fields) };
    handler(r).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    notes,
    request(method, path, opts = {}) {
      return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path, headers: opts.headers ?? {}, agent: false }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
          res.on('error', reject);
        });
        req.on('error', reject);
        req.end(opts.body);
      });
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** The value of `name` in a response's set-cookie, or null. */
export function cookieFrom(headers: http.IncomingHttpHeaders, name: string): string | null {
  for (const line of headers['set-cookie'] ?? []) {
    const [pair] = line.split(';');
    const eq = pair!.indexOf('=');
    if (pair!.slice(0, eq) === name) return pair!.slice(eq + 1);
  }
  return null;
}
