import { describe, expect, it, vi } from 'vitest';

import type { ImportedCookie } from '../cookie-database.js';
import { planImport, type PlaywrightCookieParam } from '../import-plan.js';
import { IMPORT_BATCH_SIZE, writeImport, type ImportWriteContext } from '../import-write.js';

// PAN-6045 §5.8 / D-9: domain-scoped replace, batch fallback and read-back counting.

const NOW = 1_800_000_000;

interface StoredCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly partitionKey?: string;
}

/** A context that behaves like Playwright: url cookies are host-only at the URL's directory. */
function fakeContext(options: { readonly initial?: StoredCookie[]; readonly drop?: string[] } = {}) {
  let jar: StoredCookie[] = [...(options.initial ?? [])];
  const addCookies = vi.fn(async (cookies: ReadonlyArray<PlaywrightCookieParam>) => {
    if (cookies.some((cookie) => cookie.name === 'bad')) throw new Error('Invalid cookie fields');
    for (const cookie of cookies) {
      if (options.drop?.includes(cookie.name)) continue;
      const url = cookie.url === undefined ? null : new URL(cookie.url);
      const stored: StoredCookie = {
        name: cookie.name,
        value: cookie.value,
        domain: url ? url.hostname : (cookie.domain ?? ''),
        path: url ? url.pathname.slice(0, url.pathname.lastIndexOf('/')) || '/' : (cookie.path ?? '/'),
        ...(cookie.partitionKey === undefined ? {} : { partitionKey: cookie.partitionKey }),
      };
      jar = jar.filter((existing) => !(existing.name === stored.name && existing.domain === stored.domain && existing.path === stored.path));
      jar.push(stored);
    }
  });
  const context = {
    addCookies,
    clearCookies: async (filter?: { domain?: string | RegExp }) => {
      const pattern = filter?.domain;
      jar = jar.filter((cookie) => !(pattern instanceof RegExp ? pattern.test(cookie.domain) : pattern === cookie.domain));
    },
    cookies: async () => jar.map((cookie) => ({ ...cookie, expires: -1, httpOnly: false, secure: true, sameSite: 'Lax' as const })),
  } as unknown as ImportWriteContext;
  return { context, addCookies, jar: () => jar };
}

const imported = (host: string, name: string): ImportedCookie => ({
  url: `https://${host.replace(/^\./, '')}/`,
  name,
  value: ['fixture', name].join('-'),
  domain: host.startsWith('.') ? host : undefined,
  path: '/',
  secure: true,
  httpOnly: false,
  expirationDate: NOW + 60,
  sameSite: 'lax',
});

const plan = (cookies: ImportedCookie[]) => planImport({ cookies, undecryptable: 0, undecryptableHosts: [] }, NOW);

describe('writeImport', () => {
  it('replaces cookies only for the imported domains', async () => {
    const { context, jar } = fakeContext({
      initial: [
        { name: 'old', value: 'x', domain: '.example.com', path: '/' },
        { name: 'old', value: 'x', domain: 'example.com', path: '/' },
        { name: 'keep', value: 'x', domain: 'other.com', path: '/' },
        { name: 'keep', value: 'x', domain: 'sub.example.com', path: '/' },
      ],
    });
    const result = await writeImport({ context, plan: plan([imported('.example.com', 'new')]), onProgress: () => undefined });
    expect(result).toEqual({ imported: 1, rejected: 0 });
    expect(jar().map((cookie) => `${cookie.name}@${cookie.domain}`).sort()).toEqual(['keep@other.com', 'keep@sub.example.com', 'new@.example.com']);
  });

  it('writes a rejected batch one cookie at a time and counts the reject', async () => {
    const { context, addCookies } = fakeContext();
    const result = await writeImport({
      context,
      plan: plan([imported('a.test', 'one'), imported('a.test', 'bad'), imported('b.test', 'two')]),
      onProgress: () => undefined,
    });
    expect(result).toEqual({ imported: 2, rejected: 1 });
    expect(addCookies).toHaveBeenCalledTimes(4);
  });

  it('counts by read-back, so a silently dropped cookie is not imported', async () => {
    const { context } = fakeContext({ drop: ['ghost'] });
    const planned = plan([imported('a.test', 'one'), imported('a.test', 'ghost'), imported('.b.test', 'two')]);
    const result = await writeImport({ context, plan: planned, onProgress: () => undefined });
    expect(planned.writes).toHaveLength(3);
    expect(result).toEqual({ imported: 2, rejected: 0 });
  });

  it('writes in batches of 100 and reports progress after each', async () => {
    const { context, addCookies } = fakeContext();
    const cookies = Array.from({ length: IMPORT_BATCH_SIZE + 5 }, (_, index) => imported(`d${index}.test`, `c${index}`));
    const progress: Array<[number, string | null]> = [];
    const result = await writeImport({ context, plan: plan(cookies), onProgress: (written, domain) => progress.push([written, domain]) });
    expect(addCookies).toHaveBeenCalledTimes(2);
    expect(progress.map(([written]) => written)).toEqual([IMPORT_BATCH_SIZE, IMPORT_BATCH_SIZE + 5]);
    expect(result.imported).toBe(IMPORT_BATCH_SIZE + 5);
  });

  it('keeps a host-only path that is not a directory findable on read-back', async () => {
    const { context } = fakeContext();
    const cookie = { ...imported('a.test', 'deep'), url: 'https://a.test/app', path: '/app' };
    expect(await writeImport({ context, plan: plan([cookie]), onProgress: () => undefined })).toEqual({ imported: 1, rejected: 0 });
  });
});
