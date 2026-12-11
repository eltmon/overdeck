import { describe, expect, it } from 'vitest';

import { extensionMatchPatternCovers, matchesExtensionMatchPattern, parseExtensionMatchPattern } from '../match-pattern.js';

// PAN-6048 WI-4: Chrome extension match patterns.

describe('matchesExtensionMatchPattern', () => {
  it('matches a subdomain wildcard on its scheme only', () => {
    expect(matchesExtensionMatchPattern('https://*.example.com/*', 'https://a.example.com/p')).toBe(true);
    expect(matchesExtensionMatchPattern('https://*.example.com/*', 'https://example.com/')).toBe(true);
    expect(matchesExtensionMatchPattern('https://*.example.com/*', 'http://a.example.com/p')).toBe(false);
    expect(matchesExtensionMatchPattern('https://*.example.com/*', 'https://badexample.com/p')).toBe(false);
  });

  it('matches <all_urls> and the * scheme on web schemes, never file://', () => {
    expect(matchesExtensionMatchPattern('<all_urls>', 'https://x.test/')).toBe(true);
    expect(matchesExtensionMatchPattern('<all_urls>', 'file:///etc/passwd')).toBe(false);
    expect(matchesExtensionMatchPattern('*://*/*', 'http://x.test/a')).toBe(true);
    expect(matchesExtensionMatchPattern('*://*/*', 'ftp://x.test/a')).toBe(false);
  });

  it('checks ports and paths', () => {
    expect(matchesExtensionMatchPattern('https://x.test:8443/*', 'https://x.test:8443/a')).toBe(true);
    expect(matchesExtensionMatchPattern('https://x.test:8443/*', 'https://x.test/a')).toBe(false);
    expect(matchesExtensionMatchPattern('https://x.test/docs/*', 'https://x.test/docs/a?b=1')).toBe(true);
    expect(matchesExtensionMatchPattern('https://x.test/docs/*', 'https://x.test/blog')).toBe(false);
    expect(matchesExtensionMatchPattern('not a pattern', 'https://x.test/')).toBe(false);
  });
});

describe('parseExtensionMatchPattern', () => {
  it('splits a pattern and refuses a numeric port on the * scheme', () => {
    expect(parseExtensionMatchPattern('https://*.x.test/a/*')).toEqual({ scheme: 'https', host: '*.x.test', port: '*', path: '/a/*' });
    expect(parseExtensionMatchPattern('*://x.test:80/*')).toBeNull();
    expect(parseExtensionMatchPattern('https://x.test')).toBeNull();
  });
});

describe('extensionMatchPatternCovers (PAN-6048 D-10)', () => {
  it('covers an equal pattern, a subdomain and a narrower path', () => {
    expect(extensionMatchPatternCovers('https://*.example.com/*', 'https://example.com/*')).toBe(true);
    expect(extensionMatchPatternCovers('https://*.example.com/*', 'https://a.example.com/docs/*')).toBe(true);
    expect(extensionMatchPatternCovers('*://*/*', 'https://bank.test/*')).toBe(true);
    expect(extensionMatchPatternCovers('<all_urls>', 'https://bank.test/*')).toBe(true);
  });

  it('does not cover a wider or a different pattern', () => {
    expect(extensionMatchPatternCovers('https://*.example.com/*', 'https://bank.test/*')).toBe(false);
    expect(extensionMatchPatternCovers('https://*.example.com/*', 'https://*/*')).toBe(false);
    expect(extensionMatchPatternCovers('https://*.example.com/*', '<all_urls>')).toBe(false);
    expect(extensionMatchPatternCovers('https://example.com/docs/*', 'https://example.com/*')).toBe(false);
    expect(extensionMatchPatternCovers('https://example.com/*', 'http://example.com/*')).toBe(false);
    expect(extensionMatchPatternCovers('https://example.com:8443/*', 'https://example.com/*')).toBe(false);
  });
});
