/**
 * PAN-5754 WI-10: the CLI credential and transport helper. Uses a temp OVERDECK_HOME and
 * real Unix-socket and TCP test servers.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetInternalTokenCacheForTests } from '../../internal-token.js';
import { AgentCredentialError, dashboardAuthHeaders, dashboardFetch, isIsolatedAgentContext, readAgentToken } from '../agent-credential.js';

const TOKEN = `odk_${'a'.repeat(64)}`;
let home: string;
const servers: Server[] = [];
const seen: Array<{ via: string; method: string; url: string; headers: IncomingHttpHeaders; body: string }> = [];
const originalHome = process.env.OVERDECK_HOME;
const originalUrl = process.env.OVERDECK_DASHBOARD_URL;

function serve(via: string): Server {
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => { body += chunk; });
    req.on('end', () => {
      seen.push({ via, method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ via }));
    });
  });
  servers.push(server);
  return server;
}

function listenOnSocket(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolve) => server.listen(socketPath, () => resolve()));
}

async function tcpServer(via = 'tcp'): Promise<number> {
  const server = serve(via);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
  return address.port;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-5754-cred-'));
  process.env.OVERDECK_HOME = home;
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  seen.length = 0;
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  _resetInternalTokenCacheForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  if (originalUrl === undefined) delete process.env.OVERDECK_DASHBOARD_URL;
  else process.env.OVERDECK_DASHBOARD_URL = originalUrl;
  rmSync(home, { recursive: true, force: true });
});

function isolatedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const tokenFile = join(home, 'mcp-token');
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  // A sandbox's proxy variables would route the TCP fallback; each case sets them itself.
  const { HTTP_PROXY: _proxy, http_proxy: _lowerProxy, ...base } = process.env;
  return { ...base, OVERDECK_AGENT_TOKEN_FILE: tokenFile, ...extra };
}

describe('agent credential (PAN-5754 D-3)', () => {
  it('reads a well-formed agent token and refuses a malformed one', () => {
    const env = isolatedEnv();
    expect(isIsolatedAgentContext(env)).toBe(true);
    expect(readAgentToken(env)).toBe(TOKEN);
    writeFileSync(env.OVERDECK_AGENT_TOKEN_FILE!, 'nope');
    expect(() => readAgentToken(env)).toThrow(AgentCredentialError);
  });

  it('sends the internal-token header outside an isolated context', () => {
    const env = { ...process.env, OVERDECK_AGENT_TOKEN_FILE: '' };
    expect(isIsolatedAgentContext(env)).toBe(false);
    const headers = dashboardAuthHeaders(env);
    expect(Object.keys(headers)).toEqual(['x-overdeck-internal-token']);
    expect(headers['x-overdeck-internal-token']).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('dashboardFetch (PAN-5754 D-6)', () => {
  it('sends Bearer over the agent socket and never creates the internal token', async () => {
    const socketPath = join(home, 'dashboard.sock');
    await listenOnSocket(serve('socket'), socketPath);
    const response = await dashboardFetch('/api/x?y=1', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-overdeck-internal-token': 'leak' },
      body: JSON.stringify({ a: 1 }),
    }, isolatedEnv({ OVERDECK_DASHBOARD_SOCKET: socketPath }));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ via: 'socket' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ via: 'socket', method: 'POST', url: '/api/x?y=1', body: '{"a":1}' });
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]!.headers['x-overdeck-internal-token']).toBeUndefined();
    expect(existsSync(join(home, 'internal-token'))).toBe(false);
  });

  it('falls back to TCP with Bearer when the socket does not exist', async () => {
    const port = await tcpServer();
    process.env.OVERDECK_DASHBOARD_URL = `http://127.0.0.1:${port}`;
    const response = await dashboardFetch('/api/x', {}, isolatedEnv({ OVERDECK_DASHBOARD_SOCKET: join(home, 'missing.sock') }));
    expect(await response.json()).toEqual({ via: 'tcp' });
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(existsSync(join(home, 'internal-token'))).toBe(false);
  });

  it('goes through the sandbox HTTP proxy, with its credentials, when the socket is blocked', async () => {
    const proxyPort = await tcpServer('proxy');
    process.env.OVERDECK_DASHBOARD_URL = 'http://127.0.0.1:3999';
    const response = await dashboardFetch('/api/x', { method: 'POST', body: '{"a":1}' }, isolatedEnv({
      OVERDECK_DASHBOARD_SOCKET: join(home, 'missing.sock'),
      HTTP_PROXY: `http://srt.user:p%40ss@127.0.0.1:${proxyPort}`,
    }));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ via: 'proxy' });
    expect(seen[0]).toMatchObject({ method: 'POST', url: 'http://127.0.0.1:3999/api/x', body: '{"a":1}' });
    expect(seen[0]!.headers['proxy-authorization']).toBe(`Basic ${Buffer.from('srt.user:p@ss').toString('base64')}`);
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]!.headers.host).toBe('127.0.0.1:3999');
  });

  it('uses TCP and the internal-token header outside an isolated context', async () => {
    const port = await tcpServer();
    process.env.OVERDECK_DASHBOARD_URL = `http://127.0.0.1:${port}`;
    await dashboardFetch('/api/x', { headers: { authorization: 'Bearer odk_spoof' } }, { ...process.env, OVERDECK_AGENT_TOKEN_FILE: '' });
    expect(seen[0]!.headers['x-overdeck-internal-token']).toMatch(/^[0-9a-f]{64}$/);
    expect(seen[0]!.headers.authorization).toBeUndefined();
  });

  it('names OVERDECK_AGENT_ID on browser agent routes only, outside an isolated context (PAN-6042 D-3)', async () => {
    const port = await tcpServer();
    process.env.OVERDECK_DASHBOARD_URL = `http://127.0.0.1:${port}`;
    const env = { ...process.env, OVERDECK_AGENT_TOKEN_FILE: '', OVERDECK_AGENT_ID: 'agent-pan-6042' };
    await dashboardFetch('/api/browser/agent/act', { method: 'POST', body: '{}', headers: { 'x-overdeck-browser-agent': 'spoof' } }, env);
    await dashboardFetch('/api/browser/tabs/t1/history', { method: 'POST', body: '{}' }, env);
    expect(seen[0]!.headers['x-overdeck-browser-agent']).toBe('agent-pan-6042');
    expect(seen[1]!.headers['x-overdeck-browser-agent']).toBeUndefined();
  });

  it('rejects instead of falling back to the internal token when the agent token is unreadable', async () => {
    await expect(dashboardFetch('/api/x', {}, { ...process.env, OVERDECK_AGENT_TOKEN_FILE: join(home, 'nope') })).rejects.toThrow(AgentCredentialError);
    expect(existsSync(join(home, 'internal-token'))).toBe(false);
  });
});
