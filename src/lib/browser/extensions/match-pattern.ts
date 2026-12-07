// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/shared/browser/extensions/browser-extension-match-pattern.ts @ de3f42867ac412d2f819a023a62149933c69a937
//
// PAN-6048 (browser epic PAN-6035, pillar P12): Chrome extension match patterns
// (https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns), used for context-menu
// `documentUrlPatterns`/`targetUrlPatterns` (§5.12) and granted host patterns. Ported as is.

// The host may name a port (or :* for any); without one it matches every port, as in Chrome.
const MATCH_PATTERN = /^(\*|https?|wss?|file|ftp):\/\/(\*|\*\.[^/*:]+|\[[^\]/]*\]|[^/*:]+)?(?::(\d+|\*))?(\/.*)$/;
const DEFAULT_PORTS: Record<string, string> = {
  http: '80',
  https: '443',
  ws: '80',
  wss: '443',
  ftp: '21',
};

export interface ExtensionMatchPatternParts {
  readonly scheme: string;
  readonly host: string;
  readonly port: string;
  readonly path: string;
}

/** Splits a Chrome match pattern; a missing port means any port (`*`). Null when Chrome rejects it. */
export function parseExtensionMatchPattern(pattern: string): ExtensionMatchPatternParts | null {
  const match = MATCH_PATTERN.exec(pattern);
  if (!match) {
    return null;
  }
  const [, scheme = '', host = '', port = '*', path = ''] = match;
  // Chrome rejects a numeric port on the * scheme, which has no default port.
  if (scheme === '*' && port !== '*') {
    return null;
  }
  return { scheme, host, port, path };
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  return new RegExp(`^${escaped}$`);
}

/** Chrome match-pattern test. */
export function matchesExtensionMatchPattern(pattern: string, rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  const scheme = url.protocol.slice(0, -1);
  // Extensions load without file access, so file:// URLs never match.
  if (scheme === 'file') {
    return false;
  }
  if (pattern === '<all_urls>') {
    return ['http', 'https', 'ws', 'wss', 'ftp'].includes(scheme);
  }
  const match = MATCH_PATTERN.exec(pattern);
  if (!match) {
    return false;
  }
  const [, patternScheme = '', patternHost = '', patternPort = '*', patternPath = ''] = match;
  const schemeMatches = patternScheme === '*' ? ['http', 'https', 'ws', 'wss'].includes(scheme) : patternScheme === scheme;
  if (!schemeMatches) {
    return false;
  }
  const host = url.hostname.toLowerCase();
  const wantedHost = patternHost.toLowerCase();
  const hostMatches =
    wantedHost === '*' ||
    (wantedHost.startsWith('*.') ? host === wantedHost.slice(2) || host.endsWith(wantedHost.slice(1)) : host === wantedHost);
  // Chrome rejects a numeric port on the * scheme, which has no default port, so it matches nothing.
  const portMatches = patternPort === '*' || (patternScheme !== '*' && patternPort === (url.port || DEFAULT_PORTS[scheme]));
  const path = `${url.pathname}${url.search}`;
  return hostMatches && portMatches && (patternPath === `${path}/*` || globToRegExp(patternPath).test(path));
}

/**
 * PAN-6048 addition (D-10): true when every URL the `requested` pattern can match is also matched
 * by `declared`. A permission request may only name host access the manifest declared, and a
 * requested origin counts as declared when a declared pattern covers it.
 */
export function extensionMatchPatternCovers(declared: string, requested: string): boolean {
  if (declared === requested) {
    return true;
  }
  const wanted = parseExtensionMatchPattern(requested);
  if (!wanted) {
    return false;
  }
  if (declared === '<all_urls>') {
    return ['*', 'http', 'https', 'ws', 'wss', 'ftp'].includes(wanted.scheme);
  }
  const have = parseExtensionMatchPattern(declared);
  if (!have) {
    return false;
  }
  const schemeCovers = have.scheme === wanted.scheme || (have.scheme === '*' && ['http', 'https', 'ws', 'wss'].includes(wanted.scheme));
  const haveHost = have.host.toLowerCase();
  const wantedHost = wanted.host.toLowerCase();
  const hostCovers =
    haveHost === '*' ||
    (haveHost.startsWith('*.')
      ? wantedHost === haveHost.slice(2) || wantedHost === haveHost || wantedHost.endsWith(haveHost.slice(1))
      : wantedHost === haveHost);
  const portCovers = have.port === '*' || have.port === wanted.port;
  // The requested path is read literally, so a wildcard in it is covered only by a wider declared glob.
  return schemeCovers && hostCovers && portCovers && globToRegExp(have.path).test(wanted.path);
}
