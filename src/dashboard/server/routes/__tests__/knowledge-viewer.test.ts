import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { OpenKnowledgeSetupRequiredError } from '../../../../lib/installers/open-knowledge.js';
import { markRelaySocket } from '../../public-ingress.js';
import { createKnowledgeViewerRouteHandlers, knowledgeViewerProxyUrl, resetKnowledgeViewerAccessTokensForTests, setupKnowledgeViewerProxy, type KnowledgeViewerRouteHandlers } from '../knowledge-viewer.js';

const installedStatus = {
  projectKey: 'overdeck',
  bundleConfigured: true,
  installed: true,
  starting: false,
  running: false,
  bundlePath: '/repo/knowledge',
};

describe('createKnowledgeViewerRouteHandlers', () => {
  it('executes a consented setup plan, retries ensure, invalidates the cache, and returns status', async () => {
    const plan = {
      kind: 'install-node-via-manager' as const,
      manager: 'volta' as const,
      installCommand: 'volta fetch node@24',
      steps: ['Install Node 24 with Volta without changing your default Node.'],
    };
    const ensure = vi.fn()
      .mockRejectedValueOnce(new OpenKnowledgeSetupRequiredError(plan))
      .mockResolvedValueOnce({ status: 'installed', command: '/home/tester/.local/bin/ok' });
    const executeSetupPlan = vi.fn(async () => '/home/tester/.local/bin/ok');
    const invalidateInstallationCache = vi.fn();
    const getStatus = vi.fn(async () => installedStatus);
    const handlers = createKnowledgeViewerRouteHandlers({
      ensure,
      executeSetupPlan,
      invalidateInstallationCache,
      getStatus,
    });

    const result = await handlers.install('overdeck');

    expect(result).toEqual(installedStatus);
    expect(executeSetupPlan).toHaveBeenCalledWith(plan);
    expect(ensure).toHaveBeenCalledTimes(2);
    expect(invalidateInstallationCache).toHaveBeenCalledOnce();
    expect(getStatus).toHaveBeenCalledWith('overdeck');
  });

  it('preserves the setup failure detail for the install route error response', async () => {
    const plan = {
      kind: 'install-nvm' as const,
      steps: ['Install nvm after reviewing its shell changes.'],
      manualCommand: 'npm install -g @inkeep/open-knowledge',
    };
    const handlers = createKnowledgeViewerRouteHandlers({
      ensure: vi.fn().mockRejectedValue(new OpenKnowledgeSetupRequiredError(plan)),
      executeSetupPlan: vi.fn().mockRejectedValue(new Error('nvm installer exited with code 7')),
    });

    await expect(handlers.install('overdeck')).rejects.toThrow('nvm installer exited with code 7');
  });
});

describe('setupKnowledgeViewerProxy and public requests (PAN-5492)', () => {
  const viewerHost = `knowledge-${Buffer.from('overdeck').toString('hex')}.overdeck.localhost`;

  /** A server with the viewer proxy and a dashboard listener; `relay` tags every connection. */
  async function withServer(relay: boolean, run: (port: number, dashboard: ReturnType<typeof vi.fn>, resolveTarget: ReturnType<typeof vi.fn>) => Promise<void>) {
    const dashboard = vi.fn();
    const resolveTarget = vi.fn(async () => null);
    const routeHandlers = { resolveTarget } as unknown as KnowledgeViewerRouteHandlers;
    const server: Server = createServer();
    if (relay) server.prependListener('connection', (socket: Socket) => markRelaySocket(socket, { clientIp: '198.51.100.7' }));
    setupKnowledgeViewerProxy(server, routeHandlers);
    server.on('request', (_req, res) => {
      dashboard();
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('dashboard');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await run((server.address() as AddressInfo).port, dashboard, resolveTarget);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  function get(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/', headers: { host: viewerHost, connection: 'close' } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('never proxies a relay request whose Host is a viewer host', async () => {
    await withServer(true, async (port, dashboard) => {
      expect(await get(port)).toBe(200);
      expect(dashboard).toHaveBeenCalledTimes(1);
    });
  });

  it('still proxies the same request on an untagged socket', async () => {
    await withServer(false, async (port, dashboard) => {
      // No viewer access token, so the viewer proxy answers 401 itself.
      expect(await get(port)).toBe(401);
      expect(dashboard).not.toHaveBeenCalled();
    });
  });
});

describe('a dropped viewer connection (PAN-7249)', () => {
  const viewerHost = `knowledge-${Buffer.from('overdeck').toString('hex')}.overdeck.localhost`;
  const access = new URL(knowledgeViewerProxyUrl('overdeck', 'overdeck.localhost'), 'http://localhost').search;

  async function listen(server: Server): Promise<number> {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  it('closes the browser socket with 1011 when the viewer drops without a close frame', async () => {
    const viewer = createServer();
    new WebSocketServer({ server: viewer }).on('connection', (ws) => ws.terminate());
    const target = `http://127.0.0.1:${await listen(viewer)}`;
    const dashboard = createServer();
    setupKnowledgeViewerProxy(dashboard, { resolveTarget: async () => target } as unknown as KnowledgeViewerRouteHandlers);
    const port = await listen(dashboard);
    const client = new WebSocket(`ws://127.0.0.1:${port}/${access}`, { headers: { host: viewerHost, origin: `http://${viewerHost}` } });
    expect(await new Promise<number>((resolve, reject) => { client.once('close', resolve); client.once('error', reject); })).toBe(1011);
    viewer.close();
    dashboard.close();
  });

  it('answers 502 when the viewer lookup fails', async () => {
    const dashboard = createServer();
    setupKnowledgeViewerProxy(dashboard, { resolveTarget: () => Promise.reject(new Error('lookup failed')) } as unknown as KnowledgeViewerRouteHandlers);
    dashboard.on('request', () => undefined);
    const port = await listen(dashboard);
    const status = await new Promise<number>((resolve, reject) => {
      httpRequest({ host: '127.0.0.1', port, path: `/${access}`, headers: { host: viewerHost, connection: 'close' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }).on('error', reject).end();
    });
    expect(status).toBe(502);
    dashboard.close();
    resetKnowledgeViewerAccessTokensForTests();
  });
});
