import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { refuseLoopbackPorts } from '../setup/live-dashboard-guard.js';

const undo: Array<() => unknown> = [];
afterEach(async () => { for (const step of undo.splice(0).reverse()) await step(); });

async function countingServer(): Promise<{ port: number; requests: () => number }> {
  let requests = 0;
  const server = createServer((_request, response) => { requests++; response.end('ok'); });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  undo.push(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return { port: (server.address() as AddressInfo).port, requests: () => requests };
}

const codeOfFetch = (url: string) => fetch(url).then(() => 'answered', (error: Error & { cause?: { code?: string } }) => error.cause?.code);

describe('tests never reach the live dashboard (PAN-7409)', () => {
  it('refuses fetch and http to a listed port, and the server sees no request', async () => {
    const listed = await countingServer();
    const other = await countingServer();
    undo.push(refuseLoopbackPorts([listed.port]));

    for (const host of ['127.0.0.1', 'localhost']) expect(await codeOfFetch(`http://${host}:${listed.port}/`)).toBe('ECONNREFUSED');
    const code = await new Promise((resolve) => {
      get({ host: '127.0.0.1', port: listed.port }, () => resolve('answered')).on('error', (error: NodeJS.ErrnoException) => resolve(error.code));
    });
    expect(code).toBe('ECONNREFUSED');
    expect(listed.requests()).toBe(0);

    expect(await codeOfFetch(`http://127.0.0.1:${other.port}/`)).toBe('answered');
    expect(other.requests()).toBe(1);
  });

  it('is installed for the dashboard and its supervisor in every test process', async () => {
    for (const port of [3011, 3012]) {
      const error = await fetch(`http://127.0.0.1:${port}/api/health`).then(() => null, (reason: Error & { cause?: Error }) => reason.cause);
      expect(error?.message).toContain('PAN-7409');
    }
  });
});
