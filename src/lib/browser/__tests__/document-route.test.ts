import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Route } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { grantDocumentExit, takeDocumentExit } from '../documents/document-exit.js';
import { EXPIRED_DOCUMENT_URL, documentUrlOf, mintDocumentGrant, revokeAllDocumentGrants, type DocumentGrant } from '../documents/document-grants.js';
import { DOCUMENT_CONTENT_SECURITY_POLICY } from '../documents/document-reader.js';
import { handleDocumentRequest, onDocumentNotice } from '../documents/document-route.js';
import type { ServerTab } from '../host-types.js';

// PAN-6052 (P16) WI-B2: the document route (D-11, D-12) with fake routes, requests and frames.

const NOW = 1_000_000;

let dir: string;
let grant: DocumentGrant;

beforeEach(async () => {
  revokeAllDocumentGrants();
  dir = await mkdtemp(join(tmpdir(), 'pan-6052-route-'));
  await mkdir(join(dir, 'site'));
  await writeFile(join(dir, 'site', 'index.html'), '<h1>Doc</h1>');
  await writeFile(join(dir, 'site', 'style.css'), 'h1{}');
  grant = await mintDocumentGrant(join(dir, 'site', 'index.html'));
});

afterEach(async () => {
  revokeAllDocumentGrants();
  await rm(dir, { recursive: true, force: true });
});

function fakeTab(tabId: string, options: { activatedAt?: number } = {}) {
  const page = { id: tabId };
  const viewer = { id: 'viewer-1', activatedAt: options.activatedAt ?? 0 };
  return {
    tabId,
    page,
    viewerSet: new Set([viewer]),
    control: { controller: 'viewer-1' },
  } as unknown as ServerTab;
}

interface FakeRequestInput {
  readonly url: string;
  readonly tab?: ServerTab;
  /** The URL the requesting frame shows. */
  readonly frameUrl?: string;
  readonly navigation?: boolean;
  readonly mainFrame?: boolean;
  readonly noFrame?: boolean;
}

function fakeRoute(input: FakeRequestInput) {
  const frame = {
    page: () => input.tab?.page ?? { id: 'unknown' },
    url: () => input.frameUrl ?? 'about:blank',
    parentFrame: () => (input.mainFrame === false ? {} : null),
  };
  const request = {
    url: () => input.url,
    frame: () => {
      if (input.noFrame) throw new Error('Service Worker requests do not have an associated frame.');
      return frame;
    },
    isNavigationRequest: () => input.navigation ?? true,
    method: () => 'GET',
    headers: () => ({}),
  };
  const route = { request: () => request, fulfill: vi.fn(async () => undefined), fallback: vi.fn(async () => undefined) };
  return route;
}

const run = async (route: ReturnType<typeof fakeRoute>, tabs: ServerTab[], now = NOW) => {
  await handleDocumentRequest(route as unknown as Route, (page) => tabs.find((tab) => tab.page === page), () => now);
  return route;
};

describe('serving documents', () => {
  it('serves the bound tab its file with the D-12 headers, and 404s other tabs and frameless requests', async () => {
    const tab = fakeTab('tab-1');
    const other = fakeTab('tab-2');
    const url = documentUrlOf(grant);
    const served = await run(fakeRoute({ url, tab }), [tab, other]);
    expect(served.fulfill).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: expect.objectContaining({
          'Content-Security-Policy': DOCUMENT_CONTENT_SECURITY_POLICY,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        }),
      }),
    );
    expect(String((served.fulfill.mock.calls[0] as unknown as [{ body: Buffer }])[0].body)).toBe('<h1>Doc</h1>');
    expect(grant.tabId).toBe('tab-1');
    expect((await run(fakeRoute({ url, tab: other }), [tab, other])).fulfill).toHaveBeenCalledWith(expect.objectContaining({ status: 404 }));
    expect((await run(fakeRoute({ url, noFrame: true }), [tab])).fulfill).toHaveBeenCalledWith(expect.objectContaining({ status: 404 }));
  });

  it('serves a subresource only to a frame on the same document origin', async () => {
    const tab = fakeTab('tab-1');
    const page = documentUrlOf(grant);
    const css = page.replace('index.html', 'style.css');
    const fromDocument = await run(fakeRoute({ url: css, tab, frameUrl: page, navigation: false }), [tab]);
    expect(fromDocument.fulfill).toHaveBeenCalledWith(expect.objectContaining({ status: 200, contentType: 'text/css; charset=utf-8' }));
    const fromWeb = await run(fakeRoute({ url: css, tab, frameUrl: 'https://evil.example/', navigation: false }), [tab]);
    expect(fromWeb.fulfill).toHaveBeenCalledWith(expect.objectContaining({ status: 404 }));
  });

  it('answers an unknown or expired grant with the expired page', async () => {
    const tab = fakeTab('tab-1');
    const route = await run(fakeRoute({ url: EXPIRED_DOCUMENT_URL, tab }), [tab]);
    const answer = (route.fulfill.mock.calls[0] as unknown as [{ status: number; body: string }])[0];
    expect(answer.status).toBe(404);
    expect(answer.body).toContain('This document link has expired.');
  });

  it('reports a refused path as a notice', async () => {
    const tab = fakeTab('tab-1');
    const messages: string[] = [];
    const stop = onDocumentNotice((_tab, message) => messages.push(message));
    const page = documentUrlOf(grant);
    await run(fakeRoute({ url: page.replace('index.html', '.env'), tab, frameUrl: page, navigation: false }), [tab]);
    await run(fakeRoute({ url: page.replace('index.html', 'missing.png'), tab, frameUrl: page, navigation: false }), [tab]);
    stop();
    expect(messages).toEqual(['This page asked for .env, which is outside its folder. Documents read only their own folder and below.']);
  });
});

describe('document exits', () => {
  const offOrigin = (tab: ServerTab, extra: Partial<FakeRequestInput> = {}) =>
    fakeRoute({ url: 'http://127.0.0.1:9/x', tab, frameUrl: documentUrlOf(grant), ...extra });

  it('answers an exit with no pass 204, lets a host pass through once', async () => {
    const tab = fakeTab('tab-1');
    const blocked = await run(offOrigin(tab), [tab]);
    expect(blocked.fulfill).toHaveBeenCalledWith({ status: 204, body: '' });
    expect(blocked.fallback).not.toHaveBeenCalled();

    grantDocumentExit(tab, NOW);
    const passed = await run(offOrigin(tab), [tab]);
    expect(passed.fallback).toHaveBeenCalled();
    expect(passed.fulfill).not.toHaveBeenCalled();
    expect((await run(offOrigin(tab), [tab])).fulfill).toHaveBeenCalledWith({ status: 204, body: '' });
  });

  it('lets a controller activation within 2 s through once, and refuses one 2.1 s old', async () => {
    const recent = fakeTab('tab-1', { activatedAt: NOW - 1_900 });
    expect((await run(offOrigin(recent), [recent])).fallback).toHaveBeenCalled();
    expect((await run(offOrigin(recent), [recent])).fulfill).toHaveBeenCalledWith({ status: 204, body: '' });
    const stale = fakeTab('tab-2', { activatedAt: NOW - 2_100 });
    expect((await run(offOrigin(stale), [stale])).fulfill).toHaveBeenCalledWith({ status: 204, body: '' });
  });

  it('keeps a page that stays after a click, also from its blob: page, and lets only a host pass out (PAN-8319)', async () => {
    const stays = await mintDocumentGrant(join(dir, 'site', 'index.html'), { stays: true });
    const tab = fakeTab('tab-1', { activatedAt: NOW - 100 });
    const messages: string[] = [];
    const stop = onDocumentNotice((_tab, message) => messages.push(message));
    for (const frameUrl of [documentUrlOf(stays), `blob:https://${stays.id}.doc.overdeck.invalid/8db414bc-0000-4000-8000-000000000000`]) {
      const kept = await run(offOrigin(tab, { frameUrl }), [tab]);
      expect(kept.fulfill).toHaveBeenCalledWith({ status: 204, body: '' });
      expect(kept.fallback).not.toHaveBeenCalled();
    }
    stop();
    expect(messages).toEqual(Array(2).fill('The page tried to open http://127.0.0.1:9. This page cannot leave its folder.'));
    grantDocumentExit(tab, NOW);
    expect((await run(offOrigin(tab, { frameUrl: documentUrlOf(stays) }), [tab])).fallback).toHaveBeenCalled();
    // The same click still lets a document without the mark leave.
    expect((await run(offOrigin(tab), [tab])).fallback).toHaveBeenCalled();
  });

  it('blocks an exit from a same-origin blob: page of a document (review finding)', async () => {
    const tab = fakeTab('tab-1');
    const blobPage = `blob:https://${grant.id}.doc.overdeck.invalid/8db414bc-0000-4000-8000-000000000000`;
    const blocked = await run(offOrigin(tab, { frameUrl: blobPage }), [tab]);
    expect(blocked.fulfill).toHaveBeenCalledWith({ status: 204, body: '' });
    expect(blocked.fallback).not.toHaveBeenCalled();
  });

  it('uses up a host pass on any main-frame navigation, so the opened document cannot leave with it', async () => {
    const tab = fakeTab('tab-1');
    grantDocumentExit(tab, NOW);
    await run(fakeRoute({ url: documentUrlOf(grant), tab, frameUrl: 'about:blank' }), [tab]);
    expect((await run(offOrigin(tab), [tab])).fulfill).toHaveBeenCalledWith({ status: 204, body: '' });
  });

  it('expires a host pass after 5 s', () => {
    const tab = fakeTab('tab-1');
    grantDocumentExit(tab, NOW);
    expect(takeDocumentExit(tab, NOW + 5_001)).toBe(false);
  });

  it('leaves web pages, subframes and subresources to the next route', async () => {
    const tab = fakeTab('tab-1');
    expect((await run(fakeRoute({ url: 'https://b.example/', tab, frameUrl: 'https://a.example/' }), [tab])).fallback).toHaveBeenCalled();
    expect((await run(offOrigin(tab, { mainFrame: false }), [tab])).fallback).toHaveBeenCalled();
    expect((await run(offOrigin(tab, { navigation: false }), [tab])).fallback).toHaveBeenCalled();
  });
});
