import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FaviconStore } from '../favicon-store.js';
import { MAX_FAVICON_RESPONSE_BYTES, selectFaviconCandidates } from '../tab-favicon.js';
import { hostHarness, settle, stopServerBrowser, type FakeCdp, type HostHarness } from './browser-host-fakes.js';

// PAN-6039 (WI-13, FR-13): the tab's favicon, captured on the host and stored per origin.

afterEach(async () => {
  await stopServerBrowser();
});

const PNG = `data:image/png;base64,${'A'.repeat(64)}`;

function memoryFavicons(seed: Record<string, string> = {}): FaviconStore & { readonly rows: Map<string, string> } {
  const rows = new Map(Object.entries(seed));
  return {
    rows,
    get: async (origin) => rows.get(origin) ?? null,
    getMany: async (origins) => new Map(origins.filter((origin) => rows.has(origin)).map((origin) => [origin, rows.get(origin)!])),
    set: async (origin, dataUrl) => void rows.set(origin, dataUrl),
  };
}

const response = (bytes: number, type = 'image/x-icon') => ({
  ok: () => true,
  headers: () => ({ 'content-type': type }),
  body: async () => Buffer.alloc(bytes, 1),
});

/** Answers the candidate list and the raster script the way the isolated world would. */
function scriptPage(cdp: FakeCdp, links: string[]) {
  const rastered: string[] = [];
  cdp.reply = (method, params) => {
    const expression = (params as { expression?: string } | undefined)?.expression ?? '';
    if (method !== 'Runtime.evaluate') return undefined;
    if (expression.includes('link[rel~="icon" i]')) return { result: { value: links } };
    if (expression.includes('toDataURL')) {
      rastered.push(expression);
      return { result: { value: PNG } };
    }
    return undefined;
  };
  return rastered;
}

async function openTab(harness: HostHarness, url: string) {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url }));
  await settle();
  return { host, snapshot, page: harness.context.pagesOpened.at(-1)!, cdp: harness.context.cdps.get(harness.context.pagesOpened.at(-1)!)! };
}

describe('selectFaviconCandidates', () => {
  it('keeps supported, distinct candidates in page order, at most 8', () => {
    const many = Array.from({ length: 12 }, (_, index) => `https://a.test/${index}.ico`);
    expect(selectFaviconCandidates(['javascript:x', 'https://a.test/0.ico', ...many, 'data:image/svg+xml,<svg/>'])).toEqual(many.slice(0, 8));
    expect(selectFaviconCandidates(['data:text/html,x', 'data:image/png;base64,AA'])).toEqual(['data:image/png;base64,AA']);
  });
});

describe('favicon capture on the host', () => {
  it('skips an icon over 100 KB, keeps the next one and stores it for the origin', async () => {
    const favicons = memoryFavicons();
    const harness = hostHarness({ deps: { favicons } });
    const get = vi.fn(async (url: string) => (url.endsWith('big.png') ? response(MAX_FAVICON_RESPONSE_BYTES + 1, 'image/png') : response(400)));
    (harness.context as unknown as { request: unknown }).request = { get };
    const { host, snapshot, page, cdp } = await openTab(harness, 'https://a.test/');
    const rastered = scriptPage(cdp, ['https://a.test/big.png', 'https://a.test/small.ico']);
    page.load('https://a.test/', 'A');
    await settle();
    await vi.waitFor(async () => expect((await Effect.runPromise(host.getTab(snapshot.tabId))).favicon).toBe(PNG));
    expect(get.mock.calls.map(([url]) => url)).toEqual(['https://a.test/big.png', 'https://a.test/small.ico']);
    expect(rastered).toHaveLength(1);
    expect(rastered[0]).toContain('data:image/x-icon;base64,');
    expect(favicons.rows.get('https://a.test')).toBe(PNG);
  });

  it("tries the origin's /favicon.ico when the page lists no icon, and skips a response that is not an image", async () => {
    const harness = hostHarness({ deps: { favicons: memoryFavicons() } });
    const get = vi.fn(async () => response(400, 'text/html'));
    (harness.context as unknown as { request: unknown }).request = { get };
    const { host, snapshot, page, cdp } = await openTab(harness, 'https://a.test/');
    scriptPage(cdp, []);
    page.load('https://a.test/', 'A');
    await settle();
    await vi.waitFor(() => expect(get).toHaveBeenCalledWith('https://a.test/favicon.ico', { timeout: 5000, maxRedirects: 3 }));
    expect((await Effect.runPromise(host.getTab(snapshot.tabId))).favicon).toBeUndefined();
  });

  it("shows the origin's stored icon before any fetch", async () => {
    const harness = hostHarness({ deps: { favicons: memoryFavicons({ 'https://a.test': PNG }) } });
    const get = vi.fn(async () => response(400));
    (harness.context as unknown as { request: unknown }).request = { get };
    const { host, snapshot } = await openTab(harness, 'https://a.test/');
    expect((await Effect.runPromise(host.getTab(snapshot.tabId))).favicon).toBe(PNG);
    expect(get).not.toHaveBeenCalled();
  });

  it('stores nothing for an incognito tab', async () => {
    const favicons = memoryFavicons();
    const harness = hostHarness({ deps: { favicons } });
    const host = await harness.host();
    const opened = await Effect.runPromise(
      host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/', profileId: 'incognito' }),
    );
    await settle();
    const context = harness.contexts.get('incognito')!;
    (context as unknown as { request: unknown }).request = { get: vi.fn(async () => response(400)) };
    const page = context.pagesOpened.at(-1)!;
    scriptPage(context.cdps.get(page)!, ['https://a.test/icon.ico']);
    page.load('https://a.test/', 'A');
    await settle();
    // Captured and shown, but never stored.
    await vi.waitFor(async () => expect((await Effect.runPromise(host.getTab(opened.tabId))).favicon).toBe(PNG));
    expect(favicons.rows.size).toBe(0);
  });
});
