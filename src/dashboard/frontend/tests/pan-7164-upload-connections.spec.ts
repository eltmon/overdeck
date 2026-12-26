/**
 * PAN-7164: an upload gets through while the polls of two tabs hang. A browser opens six HTTP/1.1
 * connections to one host for all its tabs together, and only a real browser has that limit, so this
 * runs the real modules (`fixtures/upload-page.ts`) against a small server that stops answering polls.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { build } from 'vite';
import type { UploadPage } from './fixtures/upload-page.js';

declare global { interface Window { uploadPage: UploadPage } }

const CONNECTIONS = 6;
let script: string;
let server: Server;
let hang: boolean;
let hanging: number;

test.beforeAll(async () => {
  const result = await build({
    configFile: false, logLevel: 'error',
    build: { write: false, lib: { entry: fileURLToPath(new URL('./fixtures/upload-page.ts', import.meta.url)), formats: ['es'], fileName: 'page' } },
  });
  const [bundle] = [result].flat();
  if (!bundle || !('output' in bundle)) throw new Error('vite returned no bundle');
  script = bundle.output[0].code;
});

test.beforeEach(async () => {
  hang = false;
  hanging = 0;
  server = createServer((request, response) => {
    if (request.url === '/') return void response.setHeader('content-type', 'text/html').end('<script type="module" src="/page.js"></script>');
    if (request.url === '/page.js') return void response.setHeader('content-type', 'text/javascript').end(script);
    if (request.url!.startsWith('/api/poll/') && hang) {
      hanging += 1;
      response.on('close', () => { hanging -= 1; });
      return;
    }
    request.resume().on('end', () => response.setHeader('content-type', 'application/json').end('{"path":"/stored/shot.png"}'));
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
});

test.afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

for (const [which, from] of [['first', 0], ['last', 1]] as const) {
  test(`an upload from the ${which} of two busy tabs gets a connection, and the polls go on afterwards`, async ({ context }) => {
    const tabs = [await context.newPage(), await context.newPage()];
    for (const [i, tab] of tabs.entries()) {
      await tab.goto(`http://localhost:${(server.address() as AddressInfo).port}/`);
      await tab.waitForFunction(() => window.uploadPage !== undefined);
      await tab.evaluate(([n, count]) => window.uploadPage.poll(n!, count!), [i, CONNECTIONS]);
    }
    hang = true;
    for (const [i, tab] of tabs.entries()) {
      await tab.evaluate(([n, count]) => { void window.uploadPage.poll(n!, count!).catch(() => {}); }, [i, CONNECTIONS]);
    }
    await expect.poll(() => hanging).toBe(CONNECTIONS);

    expect(await tabs[from]!.evaluate(() => window.uploadPage.upload())).toBe('/stored/shot.png');
    await expect.poll(() => hanging).toBe(CONNECTIONS);
  });
}
