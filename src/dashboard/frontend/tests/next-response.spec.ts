/**
 * PAN-7016: regression spec for the `nextResponse` fixture (`./fixtures/next-response.ts`).
 *
 * Routes a fake origin with `page.route`, so no isolated dashboard or real server is needed.
 * Each test fetches from inside the page with `page.evaluate`, swallowing fetch errors there
 * so a route that aborts never throws across the page/test boundary.
 */
import { test, expect } from '@playwright/test';

import { nextResponse, nextLoadResponse, isGet } from './fixtures/next-response.js';

const ORIGIN = 'http://next-response.test';

/** Fetches `path` from inside the page and resolves with its status, or 0 on a network error. */
function fetchPath(page: import('@playwright/test').Page, path: string): Promise<number> {
  return page.evaluate((p) => fetch(p).then((r) => r.status, () => 0), path);
}

test.describe('nextResponse (PAN-7016)', () => {
  test.beforeEach(async ({ page }) => {
    await page.route(`${ORIGIN}/`, (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>t</title>' }),
    );
    await page.goto(`${ORIGIN}/`);
  });

  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('answers with the first matching request sent after the call', async ({ page }) => {
    await page.route(`${ORIGIN}/a`, (route) => route.fulfill({ status: 200, body: 'a' }));
    await page.route(`${ORIGIN}/b`, (route) => route.fulfill({ status: 201, body: 'b' }));

    await fetchPath(page, '/a');

    const answered = nextResponse(page, (request) => new URL(request.url()).pathname === '/b');
    await fetchPath(page, '/a');
    await fetchPath(page, '/b');

    const response = await answered;
    expect(response.status()).toBe(201);
    expect(response.url()).toMatch(/\/b$/);
  });

  test('waits until the answer arrives', async ({ page }) => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`${ORIGIN}/slow`, async (route) => {
      await held;
      await route.fulfill({ status: 200, body: 'slow' });
    });

    const answered = nextResponse(page, (request) => new URL(request.url()).pathname === '/slow');
    const fetchDone = fetchPath(page, '/slow');

    const race = await Promise.race([
      answered.then(() => 'answered' as const),
      page.evaluate(() => 'pending' as const),
    ]);
    expect(race).toBe('pending');

    release();
    const response = await answered;
    expect(response.status()).toBe(200);
    await fetchDone;
  });

  test('skips a matching request that fails', async ({ page }) => {
    let calls = 0;
    await page.route(`${ORIGIN}/flaky`, (route) => {
      calls += 1;
      if (calls === 1) {
        void route.abort();
        return;
      }
      void route.fulfill({ status: 200, body: 'flaky' });
    });

    const answered = nextResponse(page, (request) => new URL(request.url()).pathname === '/flaky');
    await fetchPath(page, '/flaky');
    await fetchPath(page, '/flaky');

    const response = await answered;
    expect(response.status()).toBe(200);
  });

  test('skips a response that accept rejects', async ({ page }) => {
    let calls = 0;
    await page.route(`${ORIGIN}/poll`, (route) => {
      calls += 1;
      void route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ n: calls }),
      });
    });

    const isPoll = (request: import('@playwright/test').Request) => new URL(request.url()).pathname === '/poll';
    const answered = nextResponse(page, isPoll, async (response) => (await response.json()).n === 2);
    await fetchPath(page, '/poll');
    await fetchPath(page, '/poll');

    const response = await answered;
    expect((await response.json()).n).toBe(2);
  });

  test('nextLoadResponse skips a read the old page sends after the call', async ({ page }) => {
    let reads = 0;
    await page.route(`${ORIGIN}/read`, (route) => {
      reads += 1;
      return route.fulfill({ json: { read: reads } });
    });
    await page.route(`${ORIGIN}/next`, (route) =>
      route.fulfill({ contentType: 'text/html', body: "<script>fetch('/read')</script>" }));

    const loaded = nextLoadResponse(page, isGet('/read'));
    await fetchPath(page, '/read');
    await page.goto(`${ORIGIN}/next`);

    expect(await (await loaded).json()).toEqual({ read: 2 });
  });
});
