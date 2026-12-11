/**
 * The localhost label proxy in the real browser host (PAN-6047 WI-7, checkpoint CP-5). Run after
 * `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/label-proxy.slow.test.ts
 *
 * A Vite-like dev server (Node http + a `ws` echo) listens on 127.0.0.1; the page opens through
 * its `*.preview.localhost` label URL in a context of the host's own pool, then opens a WebSocket
 * back to the same label host and expects the echo. Chromium resolves `*.localhost` to loopback.
 *
 * CP-5 result (2026-12-07, Chromium from playwright-core, headless): the page loads and the
 * WebSocket echo arrives through the label URL; the CP-5 fallback (labels for plain HTTP only) is
 * not needed.
 */
import * as NodeFS from 'node:fs';
import * as NodeHttp from 'node:http';
import type * as NodeNet from 'node:net';
import * as NodeOS from 'node:os';
import * as NodePath from 'node:path';

import { chromium } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';

import { LocalhostLabelProxy } from '../dev-servers/label-proxy.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';

const PAGE = `<!doctype html><title>labelled</title><p id="out">waiting</p>
<script>
  const socket = new WebSocket('ws://' + location.host + '/hmr');
  socket.onopen = () => socket.send('ping');
  socket.onmessage = (event) => { document.getElementById('out').textContent = String(event.data); };
  socket.onerror = () => { document.getElementById('out').textContent = 'error'; };
</script>`;

describe('localhost label proxy in the real host (PAN-6047 CP-5)', () => {
  it('serves an HTTP page and a WebSocket echo through a label URL', async () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), 'overdeck-label-proxy-'));
    const server = NodeHttp.createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
    const sockets = new WebSocketServer({ server });
    sockets.on('connection', (socket) => socket.on('message', (data) => socket.send(`echo:${String(data)}`)));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as NodeNet.AddressInfo).port;
    const labels = new LocalhostLabelProxy();
    const pool = new ServerBrowserContexts({
      profilesDir: directory,
      executable: async () => chromium.executablePath(),
      env: process.env,
      sandbox: false,
      chrome: { version: '', platform: process.platform },
    });
    try {
      const { url } = await labels.registerRoute({ owner: { kind: 'conversation', name: 'Fix Login!!' }, port });
      expect(url).toBe(`http://fix-login-${port}.preview.localhost:${labels.port}/`);
      const context = await pool.contextFor('default');
      const page = await context.newPage();
      await page.goto(url);
      expect(await page.title()).toBe('labelled');
      await page.waitForFunction(() => document.getElementById('out')?.textContent !== 'waiting', undefined, { timeout: 10_000 });
      expect(await page.textContent('#out')).toBe('echo:ping');
    } finally {
      await pool.close();
      await labels.close();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  }, 90_000);
});
