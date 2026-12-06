/**
 * PAN-5754 WI-11: the CLI-side dashboard callers send the agent token in an isolated
 * context and never create the internal token; outside it they keep the internal-token
 * header. Real stub servers (Unix socket and TCP) under a temp OVERDECK_HOME.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const TOKEN = `odk_${'b'.repeat(64)}`;
const seen: Array<{ via: string; url: string; headers: IncomingHttpHeaders }> = [];
const servers: Server[] = [];
const home = mkdtempSync(join(tmpdir(), 'pan-5754-callers-'));
const originalEnv = { ...process.env };
let port = 0;

function stub(via: string): Server {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ via, url: req.url ?? '', headers: req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ outcome: 'appended' }));
    });
  });
  servers.push(server);
  return server;
}

beforeAll(async () => {
  const tcp = stub('tcp');
  await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', () => resolve()));
  port = (tcp.address() as { port: number }).port;
  const socketPath = join(home, 'dashboard.sock');
  const unix = stub('socket');
  await new Promise<void>((resolve) => unix.listen(socketPath, () => resolve()));
  writeFileSync(join(home, 'mcp-token'), `${TOKEN}\n`, { mode: 0o600 });
  process.env.OVERDECK_HOME = join(home, 'overdeck');
  process.env.OVERDECK_DASHBOARD_URL = `http://127.0.0.1:${port}`;
  delete process.env.OVERDECK_INTERNAL_TOKEN;
});

afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  process.env = originalEnv;
  rmSync(home, { recursive: true, force: true });
});

beforeEach(async () => {
  seen.length = 0;
  const { _resetInternalTokenCacheForTests } = await import('../../internal-token.js');
  _resetInternalTokenCacheForTests();
});

afterEach(() => {
  delete process.env.OVERDECK_AGENT_TOKEN_FILE;
  delete process.env.OVERDECK_DASHBOARD_SOCKET;
  rmSync(join(home, 'overdeck'), { recursive: true, force: true });
});

function isolate(withSocket = true): void {
  process.env.OVERDECK_AGENT_TOKEN_FILE = join(home, 'mcp-token');
  if (withSocket) process.env.OVERDECK_DASHBOARD_SOCKET = join(home, 'dashboard.sock');
}

const internalTokenFile = () => join(home, 'overdeck', 'internal-token');

describe('CLI dashboard callers in an isolated context (PAN-5754 WI-11)', () => {
  it('callDashboard goes over the agent socket with the agent token', async () => {
    isolate();
    const { callDashboard } = await import('../../../cli/commands/dashboard-call.js');
    const response = await callDashboard('/api/x', { method: 'POST', body: { a: 1 }, headers: { 'x-overdeck-internal-token': 'leak' } });
    expect(response.status).toBe(200);
    expect(seen).toEqual([expect.objectContaining({ via: 'socket', url: '/api/x' })]);
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]!.headers['x-overdeck-internal-token']).toBeUndefined();
    expect(existsSync(internalTokenFile())).toBe(false);
  });

  it('emitAgentEvent posts the heartbeat with the agent token', async () => {
    isolate();
    const { emitAgentEvent } = await import('../../agent-runtime.js');
    expect(await Effect.runPromise(emitAgentEvent('agent-pan-1', { kind: 'activity', activity: 'idle' } as never))).toBe(true);
    expect(seen[0]!.url).toBe('/api/agents/agent-pan-1/heartbeat');
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]!.headers['x-overdeck-internal-token']).toBeUndefined();
    expect(existsSync(internalTokenFile())).toBe(false);
  });

  it('the deacon event client sends the agent token when no token is given', async () => {
    isolate(false);
    const { createDeaconEventClient } = await import('../../cloister/deacon-event-client.js');
    const client = createDeaconEventClient({ dashboardUrl: `http://127.0.0.1:${port}` });
    expect(await client.appendOnce({ type: 'activity.entry', timestamp: '2026-12-03T00:00:00.000Z', payload: {} } as never, 'k1')).toBe('appended');
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(existsSync(internalTokenFile())).toBe(false);
  });

  it('the pipeline notifier forwards with the agent token and never creates the internal token', async () => {
    isolate(false);
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      const { notifyPipeline } = await import('../../pipeline-notifier.js');
      notifyPipeline({ type: 'verification.started', issueId: 'PAN-1' } as never);
      await expect.poll(() => seen.length).toBe(1);
    } finally {
      process.env.NODE_ENV = previousNodeEnv;
    }
    expect(seen[0]!.url).toBe('/api/internal/pipeline/notify');
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(existsSync(internalTokenFile())).toBe(false);
  });
});

describe('CLI dashboard callers outside isolation keep the internal token', () => {
  it('callDashboard sends the internal-token header over TCP', async () => {
    const { callDashboard } = await import('../../../cli/commands/dashboard-call.js');
    await callDashboard('/api/y', { method: 'GET' });
    expect(seen[0]).toEqual(expect.objectContaining({ via: 'tcp', url: '/api/y' }));
    expect(seen[0]!.headers['x-overdeck-internal-token']).toMatch(/^[0-9a-f]{64}$/);
    expect(seen[0]!.headers.authorization).toBeUndefined();
  });
});
