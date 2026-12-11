/**
 * A linked partition in real Chromium (PAN-6047 WI-9b, checkpoint CP-1, PRD §3). Run after
 * `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/linked-partition.slow.test.ts
 *
 * A stand-in SOCKS5 server records each CONNECT and pipes it to the real destination. The linked
 * partition must send `localhost:<port>` to it as a name (never directly), and its WebRTC must
 * gather no candidates, on the first launch and after a relaunch of the same partition.
 *
 * CP-1 result (2026-12-07, Chromium from playwright-core 1.63, headless): `localhost:<port>`
 * reached the SOCKS server as a name on both launches, and the page gathered zero WebRTC
 * candidates on both. The preference survives the relaunch, so the CP-1 fallback (forcing
 * `iceTransportPolicy: 'relay'` from a document-start script) is not needed.
 */
import * as NodeFS from 'node:fs';
import * as NodeHttp from 'node:http';
import * as NodeNet from 'node:net';
import * as NodeOS from 'node:os';
import * as NodePath from 'node:path';

import { chromium } from 'playwright-core';
import { describe, expect, it } from 'vitest';

import { ServerBrowserContexts } from '../server-browser-contexts.js';

interface SocksRequest {
  readonly host: string;
  readonly port: number;
  readonly addressType: 'name' | 'ipv4' | 'ipv6';
}

/** A minimal SOCKS5 server (no auth, CONNECT only) that records what it was asked for. */
async function startSocks(): Promise<{ readonly port: number; readonly requests: SocksRequest[]; readonly close: () => Promise<void> }> {
  const requests: SocksRequest[] = [];
  const server = NodeNet.createServer((client) => {
    client.once('data', (greeting) => {
      if (greeting[0] !== 5) return client.destroy();
      client.write(Buffer.from([5, 0]));
      client.once('data', (request) => {
        const type = request[3];
        let host: string;
        let offset: number;
        let addressType: SocksRequest['addressType'];
        if (type === 3) {
          const length = request[4]!;
          host = request.subarray(5, 5 + length).toString();
          offset = 5 + length;
          addressType = 'name';
        } else if (type === 1) {
          host = [...request.subarray(4, 8)].join('.');
          offset = 8;
          addressType = 'ipv4';
        } else {
          host = '::1';
          offset = 20;
          addressType = 'ipv6';
        }
        const port = request.readUInt16BE(offset);
        requests.push({ host, port, addressType });
        const upstream = NodeNet.connect(port, host === 'localhost' ? '127.0.0.1' : host, () => {
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.on('error', () => client.destroy());
        client.on('error', () => upstream.destroy());
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as NodeNet.AddressInfo).port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const PAGE = `<!doctype html><title>linked</title><script>
window.candidates = new Promise((resolve) => {
  const found = [];
  const connection = new RTCPeerConnection({ iceServers: [] });
  connection.createDataChannel('probe');
  connection.onicecandidate = (event) => { if (event.candidate) found.push(event.candidate.candidate); else resolve(found); };
  connection.createOffer().then((offer) => connection.setLocalDescription(offer));
  setTimeout(() => resolve(found), 4000);
});
</script>`;

describe('linked partition in real Chromium (PAN-6047 CP-1)', () => {
  it('sends localhost through SOCKS as a name and gathers no WebRTC candidates, before and after a relaunch', async () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), 'overdeck-linked-partition-'));
    const target = NodeHttp.createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = (target.address() as NodeNet.AddressInfo).port;
    const socks = await startSocks();
    const pool = new ServerBrowserContexts({
      profilesDir: directory,
      executable: async () => chromium.executablePath(),
      env: process.env,
      sandbox: false,
      chrome: { version: '', platform: process.platform },
      linkedProxy: async () => socks.port,
    });
    const host = { kind: 'linked', environmentId: 'env-test' } as const;
    try {
      for (const round of ['first launch', 'relaunch']) {
        const context = await pool.contextFor('default', undefined, host);
        const page = await context.newPage();
        await page.goto(`http://localhost:${targetPort}/`);
        expect(await page.title(), round).toBe('linked');
        const candidates = (await page.evaluate('window.candidates')) as string[];
        expect(candidates, round).toEqual([]);
        expect(socks.requests, round).toContainEqual({ host: 'localhost', port: targetPort, addressType: 'name' });
        await pool.closeContext('default', host);
      }
    } finally {
      await pool.close();
      await socks.close();
      await new Promise<void>((resolve) => target.close(() => resolve()));
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  }, 120_000);
});
