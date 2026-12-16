/**
 * PAN-6626 (FR-1, FR-2, NFR-1) — deterministic regression spec for the route-teardown guards.
 *
 * Reproduces the race without timing luck: a page.route handler calls route.fetch() /
 * reads the response body while the test holds it open with a promise handshake, then the
 * test closes the context, then the handshake resolves and the handler proceeds into the
 * disposed request context. No isolated dashboard is needed — a plain node:http server
 * stands in for the real backend.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { test, expect, type BrowserContext } from '@playwright/test';

import { closeContextQuietly, fetchForRoute, isRouteTeardownError } from './fixtures/route-teardown.js';

let server: Server;
let base: string;

test.beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/held') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (req.url === '/broken') {
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>t</title>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
});

test.afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

test('fetchForRoute returns null when the context closes before the body is read', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${base}/`);

  let outcome: unknown;
  const reached = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();

  await page.route('**/held', async (route) => {
    try {
      outcome = await fetchForRoute(route, async (response) => {
        reached.resolve();
        await closed.promise;
        return response.json();
      });
    } catch (error) {
      outcome = error;
    } finally {
      settled.resolve();
    }
  });

  void page.evaluate(() => fetch('/held').catch(() => null)).catch(() => {});

  await reached.promise;
  await context.close();
  closed.resolve();
  await settled.promise;

  expect(outcome).toBeNull();
});

// Deliberate raw route.fetch(): this test pins fetchForRoute's teardown detection to the
// real Playwright message text, so it must observe the unguarded error directly. This file
// is the one spec ESLint exempts from the route.fetch() ban (see D-6 / WI-9).
test('a raw body read after close throws an error isRouteTeardownError recognizes', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${base}/`);

  let outcome: unknown;
  const reached = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();

  await page.route('**/held', async (route) => {
    try {
      const response = await route.fetch();
      reached.resolve();
      await closed.promise;
      await response.json();
      outcome = 'no error';
    } catch (error) {
      outcome = error;
    } finally {
      settled.resolve();
    }
  });

  void page.evaluate(() => fetch('/held').catch(() => null)).catch(() => {});

  await reached.promise;
  await context.close();
  closed.resolve();
  await settled.promise;

  expect(outcome).toBeInstanceOf(Error);
  expect(isRouteTeardownError(outcome)).toBe(true);
});

// Deliberate raw route.fetch(): the handler must be an unguarded, uncaught reproduction of
// the race for closeContextQuietly to prove it swallows the failure (see D-6 / WI-9).
test('closeContextQuietly swallows an unguarded handler that throws after close', async ({ browser }) => {
  const context: BrowserContext = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${base}/`);

  const reached = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();

  await page.route('**/held', async (route) => {
    try {
      const response = await route.fetch();
      reached.resolve();
      await closed.promise;
      await response.json();
    } finally {
      settled.resolve();
    }
  });

  void page.evaluate(() => fetch('/held').catch(() => null)).catch(() => {});

  await reached.promise;
  await closeContextQuietly(context);
  closed.resolve();
  await settled.promise;
  await new Promise((resolve) => setTimeout(resolve, 250));
});

test('fetchForRoute rethrows an error that is not a teardown error', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${base}/`);

  let outcome: unknown;
  const settled = Promise.withResolvers<void>();

  await page.route('**/broken', async (route) => {
    try {
      await fetchForRoute(route, (response) => response.json());
      outcome = 'resolved';
    } catch (error) {
      outcome = error;
    } finally {
      settled.resolve();
      await route.abort().catch(() => {});
    }
  });

  void page.evaluate(() => fetch('/broken').catch(() => null)).catch(() => {});

  await settled.promise;

  expect(outcome).toBeInstanceOf(Error);
  expect(isRouteTeardownError(outcome)).toBe(false);

  await closeContextQuietly(context);
});
