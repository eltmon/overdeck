// PAN-7805: cookie paths and domains through the real import and clear code, in Playwright's real
// Chromium. Playwright 1.66 follows RFC 6265 for both; the fake context of import-write.test.ts
// cannot show that. Run with VITEST_INCLUDE_SLOW=1.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chromium, type BrowserContext } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { clearProfileCookies } from '../cookie-clear.js';
import type { ImportedCookie } from '../cookie-import/cookie-database.js';
import { planImport } from '../cookie-import/import-plan.js';
import { writeImport } from '../cookie-import/import-write.js';

const cookie = (host: string, path: string, name: string, value = name): ImportedCookie => ({
  url: `https://${host.replace(/^\./, '')}${path}`,
  name,
  value,
  domain: host.startsWith('.') ? host : undefined,
  path,
  secure: true,
  httpOnly: false,
  expirationDate: undefined,
  sameSite: 'lax',
});

const importInto = (context: BrowserContext, cookies: ImportedCookie[]) =>
  writeImport({
    context,
    plan: planImport({ cookies, undecryptable: 0, undecryptableHosts: [] }, Date.now() / 1000),
    onProgress: () => undefined,
  });

const jar = async (context: BrowserContext, url?: string) =>
  (await context.cookies(url)).map((entry) => `${entry.name}=${entry.value} ${entry.domain}${entry.path}`).sort();

describe('imported cookies with a path, in real Chromium', () => {
  let directory: string;
  let context: BrowserContext;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'overdeck-cookie-paths-'));
    context = await chromium.launchPersistentContext(directory, { headless: true, channel: 'chromium', chromiumSandbox: false });
  }, 60_000);

  afterAll(async () => {
    await context.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('counts, sends, replaces and clears them by path and domain', async () => {
    const first = await importInto(context, [
      cookie('.example.com', '/', 'root'),
      cookie('.example.com', '/app', 'domain'),
      cookie('example.com', '/app', 'host'),
      cookie('example.com', '/app/', 'host-slash'),
      cookie('example.com', '/', 'same', 'at-root'),
      cookie('example.com', '/app', 'same', 'at-app'),
      cookie('example.com', '/', '__Host-id'),
      cookie('sub.example.com', '/app', 'sub'),
      cookie('other.test', '/app', 'other'),
    ]);
    const written = await jar(context);
    const sent = {
      '/app/page': await jar(context, 'https://example.com/app/page'),
      '/application': await jar(context, 'https://example.com/application'),
      'sub /app/': await jar(context, 'https://sub.example.com/app/'),
    };
    console.log(JSON.stringify({ first, written, sent }, null, 1));
    expect(first).toEqual({ imported: 9, rejected: 0 });
    expect(written).toContain('host=host example.com/app');
    expect(written).toContain('host-slash=host-slash example.com/app/');
    const names = (list: string[]) => list.map((entry) => entry.split(' ')[0]);
    expect(names(sent['/app/page'])).toEqual(
      ['__Host-id=__Host-id', 'domain=domain', 'host-slash=host-slash', 'host=host', 'root=root', 'same=at-app', 'same=at-root'],
    );
    expect(names(sent['/application'])).toEqual(['__Host-id=__Host-id', 'root=root', 'same=at-root']);
    expect(names(sent['sub /app/'])).toEqual(['domain=domain', 'root=root', 'sub=sub']);

    // The restart keeper and the desktop mirror write back what they read: nothing widens or moves.
    const read = await context.cookies();
    await context.clearCookies();
    await context.addCookies(read);
    expect(await jar(context)).toEqual(written);

    // A second import replaces example.com whatever the path, and leaves the other two sites alone.
    expect(await importInto(context, [cookie('example.com', '/app', 'host', 'again')])).toEqual({ imported: 1, rejected: 0 });
    expect(names(await jar(context))).toEqual(['host=again', 'other=other', 'sub=sub']);

    // Only a google.com cookie goes with the Google scope, on any path.
    await context.addCookies([
      { name: 'g', value: 'g', domain: '.google.com', path: '/mail' },
      { name: 'n', value: 'n', domain: 'notgoogle.com', path: '/mail' },
    ]);
    expect(await clearProfileCookies(context, 'google')).toEqual({ removed: 1 });
    expect(names(await jar(context))).toEqual(['host=again', 'n=n', 'other=other', 'sub=sub']);
    expect(await clearProfileCookies(context, 'all')).toEqual({ removed: 4 });
    expect(await context.cookies()).toEqual([]);
  }, 60_000);

  it('reach the site on a page under their path, and no longer after the clear', async () => {
    const received: string[] = [];
    const site = createServer((request, response) => {
      if (request.url !== '/favicon.ico') received.push(`${request.url} <- ${request.headers.cookie ?? 'no cookie'}`);
      response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Site</title>');
    });
    await new Promise<void>((done) => site.listen(0, '127.0.0.1', done));
    const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    try {
      const entry = { ...cookie('127.0.0.1', '/app', 'session'), url: `${base}/app`, secure: false };
      expect(await importInto(context, [entry])).toEqual({ imported: 1, rejected: 0 });
      const page = await context.newPage();
      for (const path of ['/app', '/app/page', '/application', '/']) await page.goto(base + path);
      expect(await clearProfileCookies(context, 'all')).toEqual({ removed: 1 });
      await page.goto(`${base}/app/page`);
      console.log(received.join('\n'));
      expect(received).toEqual([
        '/app <- session=session',
        '/app/page <- session=session',
        '/application <- no cookie',
        '/ <- no cookie',
        '/app/page <- no cookie',
      ]);
    } finally {
      site.closeAllConnections();
      await new Promise((done) => site.close(done));
    }
  }, 60_000);
});
