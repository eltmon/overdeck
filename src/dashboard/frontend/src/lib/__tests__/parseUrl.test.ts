import { describe, expect, it } from 'vitest';

import { installUrlParsePolyfill, parseUrl } from '../parseUrl';

// PAN-6051 review: URL.parse is missing on iOS WebKit before 18.

describe('parseUrl', () => {
  it('parses a URL, with a base, and answers null for anything else', () => {
    expect(parseUrl('http://localhost:5173/a')?.host).toBe('localhost:5173');
    expect(parseUrl('/b', 'https://example.com/a')?.href).toBe('https://example.com/b');
    expect(parseUrl('not a url')).toBeNull();
    expect(parseUrl('')).toBeNull();
  });
});

describe('installUrlParsePolyfill', () => {
  it('adds URL.parse where it is missing and leaves a native one alone', () => {
    class Bare extends URL {}
    Object.defineProperty(Bare, 'parse', { value: undefined, configurable: true });
    const target = { URL: Bare as unknown as typeof URL };
    installUrlParsePolyfill(target);
    const parse = (target.URL as unknown as { parse: (value: string) => URL | null }).parse;
    expect(parse('https://example.com/')?.host).toBe('example.com');
    expect(parse('nope')).toBeNull();
    const native = { URL };
    const before = (URL as unknown as { parse: unknown }).parse;
    installUrlParsePolyfill(native);
    expect((URL as unknown as { parse: unknown }).parse).toBe(before);
  });
});
