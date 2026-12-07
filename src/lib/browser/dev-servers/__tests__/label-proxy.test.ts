import http, { type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { DevServers } from '../dev-servers.js';
import { baseLabel, LocalhostLabelProxy, ownerSlug, UNKNOWN_LABEL_MESSAGE } from '../label-proxy.js';

// PAN-6047 WI-7 (D-17): the *.preview.localhost label proxy.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
}

function proxy(): LocalhostLabelProxy {
  const instance = new LocalhostLabelProxy();
  cleanups.push(() => instance.close());
  return instance;
}

/** A GET through the proxy with the label URL's Host. */
function get(url: string): Promise<{ status: number; body: string }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const request = http.request(
      { hostname: '127.0.0.1', port: target.port, path: `${target.pathname}${target.search}`, headers: { host: target.host } },
      (response) => {
        let body = '';
        response.on('data', (chunk: Buffer) => (body += chunk.toString()));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    request.on('error', reject);
    request.end();
  });
}

describe('label slugs (D-17)', () => {
  it('slugs a conversation name and an issue id', () => {
    expect(baseLabel({ kind: 'conversation', name: 'Fix Login!!' }, 5173)).toBe('fix-login-5173');
    expect(baseLabel({ kind: 'issue', issueId: 'PAN-12' }, 3000)).toBe('pan-12-3000');
    expect(ownerSlug({ kind: 'conversation', name: `${'a'.repeat(29)}-bcd` })).toBe('a'.repeat(29));
    expect(ownerSlug({ kind: 'conversation', name: '!!!' })).toBe('workspace');
  });

  it('gives a taken label the -2 suffix', async () => {
    const labels = proxy();
    const first = await labels.registerRoute({ owner: { kind: 'conversation', name: 'Fix Login!!' }, port: 5173 });
    const second = await labels.registerRoute({ owner: { kind: 'conversation', name: 'fix login' }, port: 5173 });
    expect(first.label).toBe('fix-login-5173');
    expect(second.label).toBe('fix-login-5173-2');
    expect(second.url).toBe(`http://fix-login-5173-2.preview.localhost:${labels.port}/`);
    // Registering the same route again keeps its label.
    expect((await labels.registerRoute({ owner: { kind: 'conversation', name: 'Fix Login!!' }, port: 5173 })).label).toBe('fix-login-5173');
  });
});

describe('LocalhostLabelProxy', () => {
  it('forwards to the target with Host kept and X-Forwarded-Host set to the label host', async () => {
    let seen: IncomingHttpHeaders | null = null;
    const targetPort = await listen(
      http.createServer((request, response) => {
        seen = request.headers;
        response.writeHead(200, { 'content-type': 'text/plain' }).end(`hello ${request.url}`);
      }),
    );
    const labels = proxy();
    const { url } = await labels.registerRoute({ owner: { kind: 'issue', issueId: 'PAN-1' }, port: targetPort });
    const answer = await get(`${url}page?x=1`);
    expect(answer).toEqual({ status: 200, body: 'hello /page?x=1' });
    const labelHost = `pan-1-${targetPort}.preview.localhost:${labels.port}`;
    expect(seen).toMatchObject({ host: labelHost, 'x-forwarded-host': labelHost, 'x-forwarded-proto': 'http' });
  });

  it('answers 404 for an unregistered label', async () => {
    const labels = proxy();
    await labels.registerRoute({ owner: { kind: 'issue', issueId: 'PAN-1' }, port: 1 });
    expect(await get(`http://nobody-3000.preview.localhost:${labels.port}/`)).toEqual({ status: 404, body: UNKNOWN_LABEL_MESSAGE });
  });

  it('pipes a WebSocket upgrade to the target', async () => {
    const target = http.createServer();
    const sockets = new WebSocketServer({ server: target });
    sockets.on('connection', (socket) => socket.on('message', (data) => socket.send(`echo:${String(data)}`)));
    cleanups.push(() => new Promise<void>((resolve) => sockets.close(() => resolve())));
    const targetPort = await listen(target);
    const labels = proxy();
    const { url } = await labels.registerRoute({ owner: { kind: 'issue', issueId: 'PAN-1' }, port: targetPort });
    const host = new URL(url).host;
    const client = new WebSocket(`ws://127.0.0.1:${labels.port}/socket`, { headers: { host } });
    cleanups.push(async () => client.close());
    const reply = await new Promise<string>((resolve, reject) => {
      client.on('open', () => client.send('ping'));
      client.on('message', (data) => resolve(String(data)));
      client.on('error', reject);
    });
    expect(reply).toBe('echo:ping');
  });

  it('unregisters routes a new scan no longer has', async () => {
    const labels = proxy();
    const urls = await labels.replaceRoutes([{ owner: { kind: 'issue', issueId: 'PAN-1' }, port: 4000 }]);
    expect([...urls.values()]).toEqual([`http://pan-1-4000.preview.localhost:${labels.port}/`]);
    await labels.replaceRoutes([]);
    expect((await get(`http://pan-1-4000.preview.localhost:${labels.port}/`)).status).toBe(404);
  });
});

describe('DevServers labels', () => {
  it('sets labelUrl on attributed rows when labels are on', async () => {
    const registered: unknown[] = [];
    const service = new DevServers({
      collect: async () => ({ supported: true, sockets: [{ host: '127.0.0.1', port: 5173, pid: 9, processName: 'vite' }] }),
      attributionInputs: async () => ({ projectRoots: [], conversations: [], agentIssue: () => null }),
      attribute: async () => [{ kind: 'issue', issueId: 'PAN-1' }],
      webProbe: { isWeb: async () => true },
      configuredPorts: async () => [],
      refusedPorts: async () => new Set(),
      portDiscovery: () => true,
      labels: {
        enabled: () => true,
        replaceRoutes: async (routes) => {
          registered.push(...routes);
          return new Map([['issue:PAN-1|5173', 'http://pan-1-5173.preview.localhost:41234/']]);
        },
      },
    });
    const { servers } = await service.list({ owner: { kind: 'issue', issueId: 'PAN-1' } });
    expect(servers[0]?.labelUrl).toBe('http://pan-1-5173.preview.localhost:41234/');
    expect(registered).toEqual([{ owner: { kind: 'issue', issueId: 'PAN-1' }, port: 5173 }]);
  });
});
