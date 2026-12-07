/**
 * Linked partitions through the real tunnel handler (PAN-6047 WI-12, checkpoints CP-2 and CP-3).
 * Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/linked-tunnel.slow.test.ts
 *
 * A linked partition of the host's own context pool launches through home's SOCKS server
 * (linked-socks.ts). Its tunnels open to the real `/ws/browser-tunnel` handler, set up in this
 * process on an HTTP server (no second Overdeck), with the channel and credential checks stubbed.
 * CP-2: a page with 30 subresources on a local test server loads through it. CP-3: the same load
 * runs with an injected channel-open delay of 300 ms and of 1 s, cold (a fresh SOCKS server, no
 * warm tunnels) and warm (a relaunched partition while the server holds its warm tunnels); the
 * four timings are printed for docs/BROWSER-ARCHITECTURE.md.
 *
 * Results (2026-12-07, Chromium from playwright-core 1.63, headless, loopback link):
 *   no delay, cold 120 ms; 300 ms delay: cold 342 ms, warm 337 ms; 1 s delay: cold 1031 ms,
 *   warm 1039 ms. CP-2 holds. CP-3: the warm load at 1 s stays under 3 s, so no follow-up issue
 *   is filed. Warm tunnels barely help here because Chromium opens about six connections at once
 *   and the pool keeps two; the load costs about one channel-open delay either way.
 */
import * as NodeFS from 'node:fs';
import * as NodeHttp from 'node:http';
import type * as NodeNet from 'node:net';
import * as NodeOS from 'node:os';
import * as NodePath from 'node:path';

import { chromium } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { setupBrowserTunnelWebSocket } from '../../../dashboard/server/ws-browser-tunnel.js';
import { MACHINE_TOKEN_SCOPES } from '../../access-tokens.js';
import { LinkedSocksServers } from '../network/linked-socks.js';
import { resolveTunnelDestination } from '../network/tunnel-destination-policy.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';

const SUBRESOURCES = 30;
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const PAGE = `<!doctype html><title>thirty</title>${Array.from({ length: SUBRESOURCES }, (_, index) => `<img src="/img/${index}.png">`).join('')}`;

async function listen(server: NodeHttp.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as NodeNet.AddressInfo).port;
}

describe('linked partition through the real tunnel handler (PAN-6047 CP-2, CP-3)', () => {
  it('loads a 30-subresource page and reports cold and warm timings', async () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), 'overdeck-linked-tunnel-'));
    const site = NodeHttp.createServer((request, response) => {
      if (request.url?.startsWith('/img/')) return void response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }).end(PIXEL);
      response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(PAGE);
    });
    const sitePort = await listen(site);
    const owner = NodeHttp.createServer();
    setupBrowserTunnelWebSocket(owner, {
      channelOf: () => ({ mode: 'link', remoteKeyHex: 'ab'.repeat(32), pairingId: null }),
      authorize: () => ({
        ok: true,
        credential: { kind: 'machine', tokenId: 't', environmentId: 'env-home', scopes: MACHINE_TOKEN_SCOPES('operator'), actor: 'operator', access: 'operator' },
      }),
      resolve: (destination) => resolveTunnelDestination(destination, { refusedPorts: async () => new Set() }),
    });
    const ownerPort = await listen(owner);
    let delayMs = 0;
    const socksFor = () =>
      new LinkedSocksServers({
        openTunnel: async () => {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          const ws = new WebSocket(`ws://127.0.0.1:${ownerPort}/ws/browser-tunnel`, { perMessageDeflate: false });
          await new Promise<void>((resolve, reject) => {
            ws.once('open', () => resolve());
            ws.once('error', reject);
          });
          return ws;
        },
        privateNetwork: () => 'all',
        label: () => 'stand-in',
      });
    let socks = socksFor();
    const pool = new ServerBrowserContexts({
      profilesDir: directory,
      executable: async () => chromium.executablePath(),
      env: process.env,
      sandbox: false,
      chrome: { version: '', platform: process.platform },
      linkedProxy: (environmentId, policyClass) => socks.portFor(environmentId, policyClass),
    });
    const host = { kind: 'linked', environmentId: 'env-stand-in' } as const;
    const load = async () => {
      const context = await pool.contextFor('default', undefined, host);
      const page = await context.newPage();
      const started = performance.now();
      await page.goto(`http://localhost:${sitePort}/`, { waitUntil: 'load' });
      const elapsed = Math.round(performance.now() - started);
      const loaded = await page.evaluate(() => [...document.images].filter((image) => image.complete && image.naturalWidth > 0).length);
      expect(loaded).toBe(SUBRESOURCES);
      return elapsed;
    };
    const timings: Record<string, number> = {};
    try {
      // CP-2: the page and its 30 subresources load through the tunnel.
      timings['no delay, cold'] = await load();
      for (const delay of [300, 1_000]) {
        await pool.closeContext('default', host);
        await socks.closeAll();
        socks = socksFor();
        delayMs = delay;
        timings[`${delay} ms, cold`] = await load();
        // Warm: relaunch the partition while the SOCKS server keeps its warm tunnels.
        await pool.closeContext('default', host);
        await new Promise((resolve) => setTimeout(resolve, delay + 200));
        timings[`${delay} ms, warm`] = await load();
      }
      process.stderr.write(`[CP-3] linked tunnel load timings (ms): ${JSON.stringify(timings)}\n`);
    } finally {
      await pool.close();
      await socks.closeAll();
      await new Promise<void>((resolve) => owner.close(() => resolve()));
      await new Promise<void>((resolve) => site.close(() => resolve()));
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  }, 180_000);
});
