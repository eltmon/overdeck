import { describe, expect, it } from 'vitest';

import { identityFor, isGoogleAuthHost, rewriteIdentityHeaders, siteIdentityOverride } from '../site-identity.js';

// PAN-6044 WI-8: identity modes and the ported Orca site rules (§5.7).

const browser = {
  product: 'HeadlessChrome/153.0.8010.12',
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/153.0.0.0 Safari/537.36',
};
const host = { platform: 'linux' as NodeJS.Platform, arch: 'x64', release: '7.0.0-44-generic' };

/** What P1's chromeIdentity (server-browser-contexts.ts) returned for these inputs. */
const P1_CHROME_IDENTITY = {
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36',
  userAgentMetadata: {
    brands: [
      { brand: 'Chromium', version: '153' },
      { brand: 'Google Chrome', version: '153' },
      { brand: 'Not A(Brand', version: '99' },
    ],
    fullVersionList: [
      { brand: 'Chromium', version: '153.0.8010.12' },
      { brand: 'Google Chrome', version: '153.0.8010.12' },
      { brand: 'Not A(Brand', version: '99.0.0.0' },
    ],
    platform: 'Linux',
    platformVersion: '7.0.0-44-generic',
    architecture: 'x86',
    bitness: '64',
    model: '',
    mobile: false,
    wow64: false,
  },
};

describe('identityFor', () => {
  it("'chrome' returns exactly what P1's chromeIdentity returned", () => {
    expect(identityFor('chrome', browser, host)).toEqual(P1_CHROME_IDENTITY);
  });

  it("'standard' has no Google Chrome brand and no HeadlessChrome token", () => {
    const identity = identityFor('standard', browser, host)!;
    expect(identity.userAgent).toBe(P1_CHROME_IDENTITY.userAgent);
    expect(identity.userAgent).not.toContain('HeadlessChrome');
    expect(identity.userAgentMetadata.brands).toEqual([
      { brand: 'Chromium', version: '153' },
      { brand: 'Not A(Brand', version: '99' },
    ]);
    expect(identity.userAgentMetadata.fullVersionList).toEqual([
      { brand: 'Chromium', version: '153.0.8010.12' },
      { brand: 'Not A(Brand', version: '99.0.0.0' },
    ]);
  });

  it('returns null for a product it cannot read', () => {
    expect(identityFor('standard', { product: 'Firefox/1', userAgent: 'x' }, host)).toBeNull();
  });
});

describe('siteIdentityOverride (the §5.7 rule table)', () => {
  const override = (hostname: string, isMainFrame: boolean, mode: 'standard' | 'chrome', mobilePreset = false) =>
    siteIdentityOverride({ hostname, isMainFrame, mobilePreset, mode });

  it('row 1: Google sign-in hosts always get standard', () => {
    expect(isGoogleAuthHost('accounts.google.com')).toBe(true);
    expect(isGoogleAuthHost('accounts.youtube.com')).toBe(true);
    expect(isGoogleAuthHost('mail.google.com')).toBe(false);
    expect(override('accounts.google.com', true, 'chrome')).toBe('standard');
    expect(override('accounts.youtube.com', false, 'chrome')).toBe('standard');
  });

  it('row 2: Chase in any frame gets chrome in standard mode', () => {
    expect(override('chase.com', true, 'standard')).toBe('chrome');
    expect(override('secure.chase.com', false, 'standard')).toBe('chrome');
    expect(override('notchase.com', false, 'standard')).toBeNull();
  });

  it('row 3: Coupang, Danawa and SSG get chrome at top level only, not under a mobile preset', () => {
    expect(override('www.coupang.com', true, 'standard')).toBe('chrome');
    expect(override('coupang.com', false, 'standard')).toBeNull();
    expect(override('danawa.com', true, 'standard')).toBe('chrome');
    expect(override('ssg.com', true, 'standard')).toBe('chrome');
    expect(override('coupang.com', true, 'standard', true)).toBeNull();
  });

  it('row 4: everything else uses the mode', () => {
    expect(override('example.com', true, 'standard')).toBeNull();
    expect(override('chase.com', true, 'chrome')).toBeNull();
  });
});

describe('rewriteIdentityHeaders', () => {
  const identity = identityFor('chrome', browser, host)!;

  it('replaces User-Agent and sec-ch-ua in any case and keeps every other header', () => {
    const headers = rewriteIdentityHeaders(
      {
        'USER-AGENT': 'old',
        'Sec-CH-UA': '"Chromium";v="153"',
        'sec-ch-ua-full-version-list': 'old-list',
        'Sec-CH-UA-Platform': '"Linux"',
        Accept: 'text/html',
      },
      identity,
    );
    expect(headers).toEqual([
      { name: 'USER-AGENT', value: identity.userAgent },
      { name: 'Sec-CH-UA', value: '"Chromium";v="153", "Google Chrome";v="153", "Not A(Brand";v="99"' },
      {
        name: 'sec-ch-ua-full-version-list',
        value: '"Chromium";v="153.0.8010.12", "Google Chrome";v="153.0.8010.12", "Not A(Brand";v="99.0.0.0"',
      },
      { name: 'Sec-CH-UA-Platform', value: '"Linux"' },
      { name: 'Accept', value: 'text/html' },
    ]);
  });

  it('adds User-Agent when the request has none', () => {
    expect(rewriteIdentityHeaders({ Accept: '*/*' }, identity)).toEqual([
      { name: 'Accept', value: '*/*' },
      { name: 'User-Agent', value: identity.userAgent },
    ]);
  });
});
