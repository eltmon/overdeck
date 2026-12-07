// PAN-6045 D-16: the JSON cookie-file parser (Cookie-Editor arrays and Playwright storage state).
// Fixture values are assembled at runtime.
import { BROWSER_COOKIE_IMPORT_MAX_FILE_BYTES, BROWSER_COOKIE_IMPORT_MAX_FILE_ENTRIES } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { parseCookieFile } from '../json-cookies.js';

const value = (n: number) => ['fixture', 'value', String(n)].join('-');

describe('parseCookieFile', () => {
  it('reads a Cookie-Editor entry: expirationDate, hostOnly and sameSite no_restriction', () => {
    const text = JSON.stringify([
      {
        domain: 'app.example.com',
        hostOnly: true,
        name: 'sid',
        value: value(1),
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'no_restriction',
        expirationDate: 1_893_456_000.5,
      },
    ]);
    expect(parseCookieFile(text)).toEqual({
      ok: true,
      invalid: 0,
      invalidHosts: [],
      cookies: [
        {
          url: 'https://app.example.com/',
          name: 'sid',
          value: value(1),
          domain: undefined,
          path: '/',
          secure: true,
          httpOnly: true,
          sameSite: 'no_restriction',
          expirationDate: 1_893_456_000.5,
        },
      ],
    });
  });

  it('reads a Playwright storage state, where expires -1 is a session cookie', () => {
    const text = JSON.stringify({
      cookies: [{ name: 'pw', value: value(2), domain: '.example.com', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }],
      origins: [],
    });
    const result = parseCookieFile(text);
    expect(result).toMatchObject({ ok: true, invalid: 0 });
    if (!result.ok) throw new Error('expected cookies');
    expect(result.cookies).toHaveLength(1);
    expect(result.cookies[0]).toMatchObject({ domain: '.example.com', sameSite: 'lax', url: 'http://example.com/' });
    expect(result.cookies[0]?.expirationDate).toBeUndefined();
  });

  it('refuses a file over 5 MiB, a non-list, an empty list and a list with no cookie', () => {
    expect(parseCookieFile('x'.repeat(BROWSER_COOKIE_IMPORT_MAX_FILE_BYTES + 1))).toEqual({ ok: false, reason: 'fileTooLarge' });
    expect(parseCookieFile('{nope')).toEqual({ ok: false, reason: 'fileInvalidJson' });
    expect(parseCookieFile('{}')).toEqual({ ok: false, reason: 'fileNotArray' });
    expect(parseCookieFile('"cookies"')).toEqual({ ok: false, reason: 'fileNotArray' });
    expect(parseCookieFile('[]')).toEqual({ ok: false, reason: 'fileEmpty' });
    expect(parseCookieFile('[1, {"name": ""}]')).toEqual({ ok: false, reason: 'fileNoValidCookies', count: 2 });
  });

  it('returns the valid entries and counts the invalid ones', () => {
    const text = JSON.stringify([
      { name: 'ok', value: value(3), domain: 'a.test' },
      { name: 'no-value', domain: 'b.test' },
    ]);
    const result = parseCookieFile(text);
    expect(result).toMatchObject({ ok: true, invalid: 1, invalidHosts: ['b.test'] });
    if (!result.ok) throw new Error('expected cookies');
    expect(result.cookies.map((cookie) => cookie.name)).toEqual(['ok']);
    expect(result.cookies[0]).toMatchObject({ path: '/', secure: false, sameSite: 'unspecified', domain: undefined });
  });

  it('makes a hostOnly: false entry a domain cookie and keeps __Host- cookies host-only', () => {
    const result = parseCookieFile(
      JSON.stringify([
        { name: 'wide', value: value(4), domain: 'example.com', hostOnly: false },
        { name: '__Host-sid', value: value(5), domain: '.example.com', secure: true, hostOnly: false },
      ]),
    );
    if (!result.ok) throw new Error('expected cookies');
    expect(result.cookies.map((cookie) => cookie.domain)).toEqual(['.example.com', undefined]);
  });

  it('reads partition keys as a string or { topLevelSite }, refusing opaque and same-site keys', () => {
    const result = parseCookieFile(
      JSON.stringify([
        { name: 'a', value: value(6), domain: 'embed.test', partitionKey: 'https://example.com' },
        { name: 'b', value: value(7), domain: 'embed.test', partitionKey: { topLevelSite: 'https://example.org', hasCrossSiteAncestor: true } },
        { name: 'c', value: value(8), domain: 'embed.test', partitionKey: { topLevelSite: 'https://example.org', hasCrossSiteAncestor: false } },
        { name: 'd', value: value(9), domain: 'embed.test', partitionKey: 'https://example.com', partitionKeyOpaque: true },
        { name: 'e', value: value(10), domain: 'embed.test', partitionKey: 'not a site' },
      ]),
    );
    if (!result.ok) throw new Error('expected cookies');
    expect(result.cookies.map((cookie) => [cookie.name, cookie.partitionKey])).toEqual([
      ['a', 'https://example.com'],
      ['b', 'https://example.org'],
    ]);
    expect(result.invalid).toBe(3);
  });

  it('counts entries past 20,000 as invalid', () => {
    const entries = Array.from({ length: BROWSER_COOKIE_IMPORT_MAX_FILE_ENTRIES + 2 }, (_, index) => ({
      name: `c${index}`,
      value: 'v',
      domain: 'a.test',
    }));
    const result = parseCookieFile(JSON.stringify(entries));
    if (!result.ok) throw new Error('expected cookies');
    expect(result.cookies).toHaveLength(BROWSER_COOKIE_IMPORT_MAX_FILE_ENTRIES);
    expect(result.invalid).toBe(2);
  });
});
