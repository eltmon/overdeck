// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser-passwords/browser-password-origin.test.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046: Orca's case, plus the PRD AC-2 multi-part suffix case, recency order and the helpers.
import { describe, expect, it } from 'vitest';
import {
  matchBrowserPasswordEntries,
  registrableDomainOf,
  toBrowserPasswordOrigin,
} from '../origin.js';

const entry = (id: string, origin: string, updatedAt = 0, lastUsedAt: number | null = null) => ({
  id,
  origin,
  updatedAt,
  lastUsedAt,
});

describe('matchBrowserPasswordEntries', () => {
  it('splits exact and same-site matches and never crosses scheme or port', () => {
    const entries = [
      entry('exact', 'https://login.example.com'),
      entry('sibling', 'https://www.example.com'),
      entry('http', 'http://login.example.com'),
      entry('port', 'https://www.example.com:8443'),
      entry('other', 'https://example.org'),
      entry('pages-sibling', 'https://bob.github.io'),
    ];
    const result = matchBrowserPasswordEntries(entries, 'https://login.example.com');
    expect(result.exact.map((e) => e.id)).toEqual(['exact']);
    expect(result.sameSite.map((e) => e.id)).toEqual(['sibling']);

    const pages = matchBrowserPasswordEntries(entries, 'https://alice.github.io');
    expect(pages.exact).toEqual([]);
    expect(pages.sameSite).toEqual([]);
  });

  it('matches a multi-part public suffix by registrable domain only', () => {
    const entries = [
      entry('exact', 'https://login.example.co.uk'),
      entry('www', 'https://www.example.co.uk'),
      entry('http', 'http://www.example.co.uk'),
      entry('port', 'https://example.co.uk:8443'),
      entry('other-site', 'https://other.co.uk'),
    ];
    const result = matchBrowserPasswordEntries(entries, 'https://login.example.co.uk');
    expect(result.exact.map((e) => e.id)).toEqual(['exact']);
    expect(result.sameSite.map((e) => e.id)).toEqual(['www']);
  });

  it('orders each group by last use, then by last update', () => {
    const entries = [
      entry('old', 'https://a.test', 1, null),
      entry('used', 'https://a.test', 0, 50),
      entry('newer', 'https://a.test', 9, null),
    ];
    expect(matchBrowserPasswordEntries(entries, 'https://a.test').exact.map((e) => e.id)).toEqual([
      'used',
      'newer',
      'old',
    ]);
  });

  it('matches nothing for a non-web page origin', () => {
    expect(matchBrowserPasswordEntries([entry('x', 'https://a.test')], 'about:blank')).toEqual({
      exact: [],
      sameSite: [],
    });
  });
});

describe('origin helpers', () => {
  it('treats IPs and single labels as their own site', () => {
    expect(registrableDomainOf('http://127.0.0.1:3000')).toBe('127.0.0.1');
    expect(registrableDomainOf('http://localhost:8080')).toBe('localhost');
    expect(registrableDomainOf('https://a.b.example.com')).toBe('example.com');
    expect(registrableDomainOf('ftp://example.com')).toBeNull();
  });

  it('reduces http(s) URLs to their origin', () => {
    expect(toBrowserPasswordOrigin('https://Example.com:443/login?x=1')).toBe('https://example.com');
    expect(toBrowserPasswordOrigin('http://a.test:8080/x')).toBe('http://a.test:8080');
    expect(toBrowserPasswordOrigin('file:///etc/passwd')).toBeNull();
    expect(toBrowserPasswordOrigin('not a url')).toBeNull();
  });
});
