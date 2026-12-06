// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/shared/browser/identity/browser-site-hosts.ts @ 7ea5734d99fd2a73bcc3a450b8b4c53d3d54249d
// upstream: src/main/browser/identity/browser-site-user-agent.ts @ 7ea5734d99fd2a73bcc3a450b8b4c53d3d54249d
//
// PAN-6044 adaptations (PRD §5.7, ORCA-17, T3-45): Orca's "Native" (Electron UA) and "Cleaned"
// (Chrome-shaped) become Overdeck's `standard` (Chromium brands) and `chrome` (Google Chrome brand
// added). The Teams rule is dropped: it only removed the Electron token, which Overdeck never
// sends. `identityFor` absorbs P1's `chromeIdentity` (server-browser-contexts.ts, from t3code).
/**
 * Browser identity: what Overdeck's Chromium tells sites it is.
 *
 * - `standard` (default) presents Chromium honestly: `Chrome/<major>.0.0.0` in the user agent
 *   (the `HeadlessChrome` token removed) and `sec-ch-ua` brands `Chromium` and `Not A(Brand`.
 * - `chrome` adds the `Google Chrome` brand (P1's behaviour).
 *
 * Per-site exceptions (`siteIdentityOverride`), in order: Google sign-in hosts always get
 * `standard`; in `standard` mode Chase (any frame) and Coupang, Danawa and SSG (top level only,
 * unless a mobile device preset is on) get `chrome`.
 */
import * as NodeOS from 'node:os';

export type IdentityKind = 'standard' | 'chrome';

// Chase's sign-in script sends a non-Chrome UA to its "System Requirements" page, including in
// Chase's own iframes, so its frames rewrite headers wherever they are embedded.
const CHROME_SHAPED_PAGE_AND_FRAME_DOMAINS = ['chase.com'];
// Coupang, Danawa and SSG answer a top-level non-Chrome request UA with a 403 bot-block page.
// Their iframes (e.g. Coupang Partners ads) on other sites keep the profile's identity.
const CHROME_SHAPED_TOP_LEVEL_ONLY_DOMAINS = ['coupang.com', 'danawa.com', 'ssg.com'];
// Google rejects sign-in from an identity claiming another browser.
const GOOGLE_AUTH_HOSTS = new Set(['accounts.google.com', 'accounts.youtube.com']);

function matchesDomain(hostname: string, domains: readonly string[]): boolean {
  return domains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

/** accounts.google.com and accounts.youtube.com always get `standard`. `hostname` is lowercase. */
export function isGoogleAuthHost(hostname: string): boolean {
  return GOOGLE_AUTH_HOSTS.has(hostname);
}

/** The identity a request to `hostname` uses instead of the mode, or null to use the mode. */
export function siteIdentityOverride(input: {
  readonly hostname: string;
  readonly isMainFrame: boolean;
  readonly mobilePreset: boolean;
  readonly mode: IdentityKind;
}): IdentityKind | null {
  const hostname = input.hostname.toLowerCase();
  if (isGoogleAuthHost(hostname)) return 'standard';
  if (input.mode !== 'standard') return null;
  if (matchesDomain(hostname, CHROME_SHAPED_PAGE_AND_FRAME_DOMAINS)) return 'chrome';
  if (input.isMainFrame && !input.mobilePreset && matchesDomain(hostname, CHROME_SHAPED_TOP_LEVEL_ONLY_DOMAINS)) {
    return 'chrome';
  }
  return null;
}

const UA_PLATFORMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'macOS',
  linux: 'Linux',
  win32: 'Windows',
};

export const chromeToken = (major: string) => `Chrome/${major}.0.0.0`;

export interface BrowserIdentity {
  readonly userAgent: string;
  readonly userAgentMetadata: {
    readonly brands: ReadonlyArray<{ readonly brand: string; readonly version: string }>;
    readonly fullVersionList: ReadonlyArray<{ readonly brand: string; readonly version: string }>;
    readonly platform: string;
    readonly platformVersion: string;
    readonly architecture: string;
    readonly bitness: string;
    readonly model: string;
    readonly mobile: boolean;
    readonly wow64: boolean;
  };
}

/** Change user agent and Sec-CH-UA together; sites block mismatches. Null for an unknown product. */
export function identityFor(
  kind: IdentityKind,
  browser: { readonly product: string; readonly userAgent: string },
  host: { readonly platform: NodeJS.Platform; readonly arch: string; readonly release?: string },
): BrowserIdentity | null {
  // A launch that already named Chrome in the user agent still reports the headless product.
  const version = /^(?:Headless)?Chrome\/((\d+)[\d.]*)/.exec(browser.product);
  const fullVersion = version?.[1];
  const major = version?.[2];
  if (!version || !fullVersion || !major) return null;
  const brands = (names: (version: string) => string) => [
    { brand: 'Chromium', version: names(major) },
    ...(kind === 'chrome' ? [{ brand: 'Google Chrome', version: names(major) }] : []),
    { brand: 'Not A(Brand', version: names('99') },
  ];
  return {
    userAgent: browser.userAgent.replace(/HeadlessChrome\/[\d.]+/, chromeToken(major)),
    userAgentMetadata: {
      brands: brands((value) => value),
      fullVersionList: brands((value) => (value === major ? fullVersion : `${value}.0.0.0`)),
      platform: UA_PLATFORMS[host.platform] ?? 'Unknown',
      platformVersion: host.platform === 'linux' ? (host.release ?? NodeOS.release()) : '',
      architecture: host.arch.startsWith('arm') ? 'arm' : 'x86',
      bitness: host.arch.endsWith('64') ? '64' : '32',
      model: '',
      mobile: false,
      wow64: false,
    },
  };
}

const brandHeader = (brands: BrowserIdentity['userAgentMetadata']['brands']) =>
  brands.map(({ brand, version }) => `"${brand}";v="${version}"`).join(', ');

/**
 * The request headers to send for `identity` (Fetch.continueRequest shape): `user-agent` is
 * replaced (or added), `sec-ch-ua` and `sec-ch-ua-full-version-list` are replaced when the
 * request carries them; header names match case-insensitively and every other header is kept.
 */
export function rewriteIdentityHeaders(
  headers: Readonly<Record<string, string>>,
  identity: BrowserIdentity,
): Array<{ name: string; value: string }> {
  const replacements: Record<string, string> = {
    'user-agent': identity.userAgent,
    'sec-ch-ua': brandHeader(identity.userAgentMetadata.brands),
    'sec-ch-ua-full-version-list': brandHeader(identity.userAgentMetadata.fullVersionList),
  };
  const out: Array<{ name: string; value: string }> = [];
  let sawUserAgent = false;
  for (const [name, value] of Object.entries(headers)) {
    const replacement = replacements[name.toLowerCase()];
    if (name.toLowerCase() === 'user-agent') sawUserAgent = true;
    out.push({ name, value: replacement ?? value });
  }
  if (!sawUserAgent) out.push({ name: 'User-Agent', value: identity.userAgent });
  return out;
}
