/**
 * PAN-8257: the messages of the `recordRouteAnswers` fixture (`./fixtures/route-answers.ts`). No
 * dashboard: `page.route` answers most requests. A local server answers the page and `open`, because
 * `route.fulfill` cannot send headers and keep the body open.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import { recordRouteAnswers } from './fixtures/route-answers.js';

let server: Server;
let origin: string;
let openBody: ServerResponse | undefined;

test.beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === '/api/open') {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
      response.write('{"a":');
      openBody = response;
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>t</title>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

/** Sends a request from inside the page and does not wait for it. */
function ask(page: Page, name: string): Promise<void> {
  return page.evaluate((path) => void fetch(path).then((response) => response.text()).catch(() => undefined), `/api/${name}`);
}

test('names each missing route and what was seen of it', async ({ page }) => {
  const names = ['unasked', 'held', 'aborted', 'refused', 'open', 'text', 'twice'];
  const recorded = recordRouteAnswers(page, names);
  let twice = 0;
  await page.route('**/api/held', () => new Promise<void>(() => {}));
  await page.route('**/api/aborted', (route) => route.abort('aborted'));
  await page.route('**/api/refused', (route) => route.fulfill({ status: 503, json: { error: 'starting' } }));
  await page.route('**/api/text', (route) => route.fulfill({ status: 200, body: 'not JSON' }));
  await page.route('**/api/twice', (route) => (++twice === 1 ? route.abort('aborted') : route.fulfill({ status: 503 })));
  await page.goto(`${origin}/`);

  for (const name of ['held', 'aborted', 'refused', 'open', 'text']) await ask(page, name);
  await ask(page, 'twice');
  await expect.poll(() => recorded.missing()).toContain('twice: net::ERR_ABORTED');
  await ask(page, 'twice');

  await expect.poll(() => recorded.missing()).toEqual([
    'unasked: never asked',
    'held: no answer yet',
    'aborted: net::ERR_ABORTED',
    'refused: status 503',
    'open: status 200, body not read yet',
    expect.stringMatching(/^text: status 200, unreadable: \S/),
    'twice: net::ERR_ABORTED, status 503',
  ]);

  // A lost body also fails the request, and that must not hide that a status arrived.
  const failed = page.waitForEvent('requestfailed', (request) => request.url().endsWith('/api/open'));
  openBody!.destroy();
  await failed;
  await expect.poll(() => recorded.missing()).toContainEqual(expect.stringMatching(/^open: status 200, unreadable: \S/));
});

test('a route that answers after a lost attempt is not missing', async ({ page }) => {
  const recorded = recordRouteAnswers(page, ['health']);
  await page.route('**/api/health', (route) => route.fulfill({ json: { buildCommit: 'abc' } }));
  // Routes match newest first, so this one takes the first request only.
  await page.route('**/api/health', (route) => route.abort('aborted'), { times: 1 });
  await page.goto(`${origin}/`);

  await ask(page, 'health');
  await expect.poll(() => recorded.missing()).toEqual(['health: net::ERR_ABORTED']);
  await ask(page, 'health');

  await expect.poll(() => recorded.missing()).toEqual([]);
  expect(recorded.answers.get('health')).toEqual({ buildCommit: 'abc' });
});
