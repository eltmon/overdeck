// PAN-6243 (FR-2): the redirect URI rules the gateway applies at registration
// and at authorize, copied from the machine's rules in
// src/lib/mcp/oauth-flow.ts (the relay image cannot import the dashboard tree).
// A redirect URI is absolute, carries no fragment, and uses https or http on a
// loopback host; a registered http loopback URI matches on any port (RFC 8252).

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);
export const MAX_REDIRECT_URI_LENGTH = 2_000;

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isLoopbackHttp(url: URL): boolean {
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

/** Null when `value` is an acceptable redirect URI; otherwise the error_description. */
export function redirectUriProblem(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_REDIRECT_URI_LENGTH) {
    return `each redirect URI must be a string of at most ${MAX_REDIRECT_URI_LENGTH} characters`;
  }
  const url = parseUrl(value);
  if (url === null) return 'each redirect URI must be an absolute URL';
  if (value.includes('#')) return 'a redirect URI must not carry a fragment';
  if (url.protocol !== 'https:' && !isLoopbackHttp(url)) return 'a redirect URI must use https, or http on 127.0.0.1, [::1] or localhost';
  return null;
}

/** Exact match, except that a registered http loopback URI matches on any port. */
export function redirectUriMatches(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  const want = parseUrl(requested);
  if (want === null || !isLoopbackHttp(want)) return false;
  want.port = '';
  return registered.some((uri) => {
    const have = parseUrl(uri);
    if (have === null || !isLoopbackHttp(have)) return false;
    have.port = '';
    return have.href === want.href;
  });
}
