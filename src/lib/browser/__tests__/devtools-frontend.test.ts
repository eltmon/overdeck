import { EventEmitter } from 'node:events';
import * as NodeFSP from 'node:fs/promises';
import * as NodeOS from 'node:os';
import { join } from 'node:path';

import type { Page } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createDevToolsFrontend,
  DEVTOOLS_STORAGE_SHIM,
  frontendHeaders,
  injectStorageShim,
  isSafeAssetPath,
  normalizeRevision,
} from '../devtools-frontend.js';

// PAN-6049 WI-5: frontend files, cache and storage shim, against a fake reader page.

const REV = '971a7443abcdef';

function fakeReader(files: Record<string, string>, options: { readonly revision?: string; readonly gotoFails?: boolean } = {}) {
  const pages: Array<{ close: ReturnType<typeof vi.fn>; evaluate: ReturnType<typeof vi.fn> }> = [];
  const readerPage = vi.fn(async () => {
    const events = new EventEmitter();
    const page = Object.assign(events, {
      goto: vi.fn(async () => {
        if (options.gotoFails) throw new Error('net::ERR_FAILED');
        return null;
      }),
      close: vi.fn(async () => {
        events.emit('close');
      }),
      evaluate: vi.fn(async (_fn: unknown, url: string) => {
        const path = url.replace('devtools://devtools/bundled/', '');
        const text = files[path];
        return text === undefined ? null : Buffer.from(text).toString('base64');
      }),
      context: () => ({
        newCDPSession: async () => ({
          send: async () => ({ revision: `@${options.revision ?? REV}`, product: 'Chrome/153.0.8010.12' }),
          detach: async () => undefined,
        }),
      }),
    });
    pages.push(page);
    return page as unknown as Page;
  });
  return { readerPage, pages };
}

let cacheDir: string;

beforeEach(async () => {
  cacheDir = await NodeFSP.mkdtemp(join(NodeOS.tmpdir(), 'devtools-frontend-'));
});
afterEach(async () => {
  vi.useRealTimers();
  await NodeFSP.rm(cacheDir, { recursive: true, force: true });
});

describe('isSafeAssetPath', () => {
  it('refuses traversal, absolute, empty-segment and unknown paths and accepts a frontend path', async () => {
    expect(isSafeAssetPath('../x.js')).toBe(false);
    expect(isSafeAssetPath('/abs.js')).toBe(false);
    expect(isSafeAssetPath('a//b.js')).toBe(false);
    expect(isSafeAssetPath('a/./b.js')).toBe(false);
    expect(isSafeAssetPath('Images/a.svg')).toBe(true);

    const { readerPage } = fakeReader({});
    const frontend = createDevToolsFrontend({ cacheDir, readerPage });
    for (const path of ['../x.js', '/abs.js', 'a//b.js', 'tool/x.exe']) {
      expect(await frontend.asset(REV, path)).toBeNull();
    }
    expect(readerPage).not.toHaveBeenCalled();
  });
});

describe('createDevToolsFrontend', () => {
  it('serves a cached file without calling the reader', async () => {
    await NodeFSP.mkdir(join(cacheDir, REV, 'Images'), { recursive: true });
    await NodeFSP.writeFile(join(cacheDir, REV, 'Images', 'a.svg'), '<svg/>');
    const { readerPage } = fakeReader({});
    const frontend = createDevToolsFrontend({ cacheDir, readerPage });
    const asset = await frontend.asset(REV, 'Images/a.svg');
    expect(Buffer.from(asset?.body ?? []).toString()).toBe('<svg/>');
    expect(asset?.contentType).toBe('image/svg+xml');
    expect(readerPage).not.toHaveBeenCalled();
  });

  it('returns null without opening the reader for a revision neither cached nor current', async () => {
    const { readerPage } = fakeReader({ 'a.js': 'x' });
    const frontend = createDevToolsFrontend({ cacheDir, readerPage });
    expect(await frontend.asset('abcdef1234', 'a.js')).toBeNull();
    expect(readerPage).not.toHaveBeenCalled();
  });

  it('caches the entry page, reads uncached files through the reader once, and prunes other revisions', async () => {
    await NodeFSP.mkdir(join(cacheDir, 'deadbeef00'), { recursive: true });
    await NodeFSP.mkdir(join(cacheDir, 'keep-me'), { recursive: true });
    const { readerPage, pages } = fakeReader({ 'devtools_app.html': '<html>', 'entrypoints/a.js': 'js' });
    const frontend = createDevToolsFrontend({ cacheDir, readerPage });
    expect(await frontend.ensureEntry()).toEqual({ revision: REV });
    expect(await NodeFSP.readFile(join(cacheDir, REV, 'devtools_app.html'), 'utf8')).toBe('<html>');
    expect((await NodeFSP.readdir(cacheDir)).sort()).toEqual([REV, 'keep-me'].sort());

    const [first, second] = await Promise.all([frontend.asset(REV, 'entrypoints/a.js'), frontend.asset(REV, 'entrypoints/a.js')]);
    expect(Buffer.from(first?.body ?? []).toString()).toBe('js');
    expect(Buffer.from(second?.body ?? []).toString()).toBe('js');
    const reads = pages[0]!.evaluate.mock.calls.filter((call) => String(call[1]).endsWith('entrypoints/a.js'));
    expect(reads).toHaveLength(1);
    expect(readerPage).toHaveBeenCalledTimes(1);

    expect(await frontend.asset(REV, 'entrypoints/missing.js')).toBeNull();
  });

  it('reports devtools_frontend_unavailable when the engine has no bundled frontend', async () => {
    const { readerPage } = fakeReader({}, { gotoFails: true });
    const frontend = createDevToolsFrontend({ cacheDir, readerPage });
    expect(await frontend.ensureEntry()).toEqual({ unavailable: 'devtools_frontend_unavailable' });
  });

  it('closes the reader page after 60 s without use', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { readerPage, pages } = fakeReader({ 'devtools_app.html': '<html>' });
    const frontend = createDevToolsFrontend({ cacheDir, readerPage });
    await frontend.ensureEntry();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(pages[0]!.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pages[0]!.close).toHaveBeenCalledTimes(1);
  });
});

describe('normalizeRevision', () => {
  it('strips the @ and falls back to a hash of the product', () => {
    expect(normalizeRevision('@971a7443', 'Chrome/1')).toBe('971a7443');
    expect(normalizeRevision(undefined, 'Chrome/1')).toMatch(/^[0-9a-f]{16}$/);
    expect(normalizeRevision('not-hex', 'Chrome/1')).toBe(normalizeRevision(undefined, 'Chrome/1'));
  });
});

describe('frontendHeaders', () => {
  it('serves the entry page no-cache with frame-ancestors self and other files immutable', () => {
    const entry = frontendHeaders('devtools_app.html');
    expect(entry['Cache-Control']).toBe('no-cache');
    expect(entry['Content-Security-Policy']).toBe("frame-ancestors 'self'");
    expect(entry['Content-Type']).toBe('text/html; charset=utf-8');
    const image = frontendHeaders('Images/a.svg');
    expect(image['Cache-Control']).toContain('immutable');
    expect(image['X-Content-Type-Options']).toBe('nosniff');
  });
});

describe('injectStorageShim', () => {
  it('puts the shim after the charset meta and before the first module script', () => {
    const html = '<!doctype html><head><meta charset="utf-8"><script type="module" src="x.js"></script></head>';
    const out = injectStorageShim(html);
    const shimAt = out.indexOf(DEVTOOLS_STORAGE_SHIM);
    expect(shimAt).toBeGreaterThan(out.indexOf('<meta charset="utf-8">'));
    expect(shimAt).toBeLessThan(out.indexOf('<script type="module"'));
  });

  it('falls back to after <head>, then to the start', () => {
    expect(injectStorageShim('<head><title>t</title></head>').startsWith('<head><script>')).toBe(true);
    expect(injectStorageShim('<p>x</p>').startsWith('<script>')).toBe(true);
  });
});

describe('DEVTOOLS_STORAGE_SHIM', () => {
  function mapStorage(initial: Record<string, string>) {
    const map = new Map(Object.entries(initial));
    return {
      map,
      store: {
        getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
        setItem: (k: string, v: string) => void map.set(k, String(v)),
        removeItem: (k: string) => void map.delete(k),
        key: (i: number) => [...map.keys()][i] ?? null,
        get length() {
          return map.size;
        },
      },
    };
  }

  it('confines DevTools to prefixed keys and keeps dashboard keys through clear()', () => {
    const local = mapStorage({ 'conv-draft:a': 'draft' });
    const window: Record<string, unknown> = { localStorage: local.store };
    new Function('window', DEVTOOLS_STORAGE_SHIM)(window);
    const ls = window.localStorage as Record<string, unknown> & { clear(): void; getItem(k: string): string | null; length: number };

    ls.x = '1';
    expect(local.map.get('overdeck-devtools:x')).toBe('1');
    expect(Object.keys(ls)).toEqual(['x']);
    expect(ls.getItem('conv-draft:a')).toBeNull();
    expect('x' in ls).toBe(true);
    expect(ls.length).toBe(1);
    ls.clear();
    expect(local.map.get('conv-draft:a')).toBe('draft');
    expect(local.map.has('overdeck-devtools:x')).toBe(false);
  });

  it('falls back to an in-memory store when the real one cannot be read', () => {
    const window: Record<string, unknown> = {};
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    new Function('window', DEVTOOLS_STORAGE_SHIM)(window);
    const ss = window.sessionStorage as { setItem(k: string, v: string): void; getItem(k: string): string | null };
    ss.setItem('a', 'b');
    expect(ss.getItem('a')).toBe('b');
  });
});
