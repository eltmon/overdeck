// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: packages/shared/src/preview.test.ts @ c60c07ab2a1
import { describe, expect, it } from 'vitest';

import { isLoopbackHost, normalizePreviewUrl, PreviewUrlNormalizationError } from '../preview-url.js';

describe('normalizePreviewUrl', () => {
  it.each([
    ['localhost:3000', 'http://localhost:3000/'],
    ['example.com', 'https://example.com/'],
    ['devbox:8080', 'https://devbox:8080/'],
    ['[::1]:3000', 'http://[::1]:3000/'],
    [' https://example.com/a b ', 'https://example.com/a%20b'],
  ])('infers or keeps the scheme for %s', (input, expected) => {
    expect(normalizePreviewUrl(input)).toBe(expected);
  });

  it.each([
    ['127.0.0.2:3000/path', 'http://127.0.0.2:3000/path'],
    ['127.255.255.254:443/path', 'http://127.255.255.254:443/path'],
    ['0x7f.0.0.2:3000', 'http://127.0.0.2:3000/'],
    ['127.0.0.2.example.com:3000', 'https://127.0.0.2.example.com:3000/'],
    ['https://127.0.0.2:80/path', 'https://127.0.0.2:80/path'],
    ['app.localhost:5173', 'http://app.localhost:5173/'],
    ['https://app.localhost:5173', 'https://app.localhost:5173/'],
    ['localhost.example.com:3000', 'https://localhost.example.com:3000/'],
  ])('infers the scheme for loopback-looking %s', (input, expected) => {
    expect(normalizePreviewUrl(input)).toBe(expected);
  });

  it.each([
    ['0.0.0.0.:44605/health', 'http://0.0.0.0:44605/health'],
    ['0.0.0.0?debug=1', 'http://0.0.0.0/?debug=1'],
    ['[::]#health', 'http://[::]/#health'],
    ['[::0]:443/health', 'http://[::]:443/health'],
  ])('infers http for wildcard address %s', (input, expected) => {
    expect(normalizePreviewUrl(input)).toBe(expected);
  });

  it.each([
    ['http:/127.0.0.1:44605/health?probe=1', 'http://127.0.0.1:44605/health?probe=1'],
    ['https:/example.com/path', 'https://example.com/path'],
  ])('keeps the host of single-slash %s', (input, expected) => {
    expect(normalizePreviewUrl(input)).toBe(expected);
  });

  it.each([
    ['http:127.0.0.1:44605/health', 'http://127.0.0.1:44605/health'],
    ['https:example.com/path', 'https://example.com/path'],
  ])('keeps the host of slashless %s', (input, expected) => {
    expect(normalizePreviewUrl(input)).toBe(expected);
  });

  it.each([
    ['http:8080', 'https://http:8080/'],
    ['https:8443/health', 'https://https:8443/health'],
  ])('preserves the bare host and port in %s', (input, expected) => {
    expect(normalizePreviewUrl(input)).toBe(expected);
  });

  it('tells callers how to open a blank tab and which URLs are accepted', () => {
    expect(() => normalizePreviewUrl('about:blank')).toThrow(/omit url when opening a new tab[^.]*blank tab/i);
    expect(() => normalizePreviewUrl('about:blank')).toThrow(/http\(s\)/i);
    expect(() => normalizePreviewUrl('about:blank')).toThrow(/schemeless host/i);
  });

  it('rejects empty input', () => {
    expect(() => normalizePreviewUrl('  ')).toThrow(expect.objectContaining({ reason: 'empty' }));
  });

  it('rejects unparseable input without retaining credentials or tokens', () => {
    const rawUrl = 'https://user:password@example.com:bad/path?access_token=secret#fragment';
    try {
      normalizePreviewUrl(rawUrl);
      expect.unreachable('expected URL normalization to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(PreviewUrlNormalizationError);
      expect(error).toMatchObject({
        inputLength: rawUrl.length,
        reason: 'parse',
        protocol: 'https:',
      });
      expect(error).not.toHaveProperty('rawUrl');
      expect((error as PreviewUrlNormalizationError).cause).toBeInstanceOf(Error);
      expect((error as PreviewUrlNormalizationError).message).not.toContain(
        ((error as PreviewUrlNormalizationError).cause as Error).message,
      );
      expect((error as PreviewUrlNormalizationError).message).not.toMatch(
        /user|password|access_token|secret|fragment/,
      );
    }
  });

  it('reports explicit non-web schemes instead of reading them as a host', () => {
    for (const [rawUrl, protocol] of [
      ['about:blank', 'about:'],
      ['mailto:alice@example.com', 'mailto:'],
      ['javascript:alert(1)', 'javascript:'],
      ['file:///etc/passwd', 'file:'],
      ['data:text/plain,hello', 'data:'],
      ['ftp://example.com', 'ftp:'],
    ] as const) {
      expect(() => normalizePreviewUrl(rawUrl)).toThrow(
        expect.objectContaining({ reason: 'unsupported-protocol', protocol }),
      );
    }
    expect(normalizePreviewUrl('localhost:3000')).toBe('http://localhost:3000/');
    expect(normalizePreviewUrl('devbox:8080')).toBe('https://devbox:8080/');
  });
});

describe('isLoopbackHost', () => {
  it.each([
    ['localhost', true],
    ['127.0.0.1', true],
    ['0.0.0.0', true],
    ['::1', true],
    ['[::1]', true],
    ['example.com', false],
    ['127.0.0.2', false],
  ])('%s → %s', (host, expected) => {
    expect(isLoopbackHost(host)).toBe(expected);
  });
});
