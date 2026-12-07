// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowserPage.ts @ c60c07ab2a1
/**
 * Chromium network error names and codes for main-frame load failures (PAN-6037,
 * T3-16). The tab sets `LoadFailed{code, description}` from these. Ported subset of
 * ServerBrowserPage.ts; the rest of that file is automation and capture.
 */

export const NET_ERROR_CODES: Readonly<Record<string, number>> = {
  ERR_FAILED: -2,
  ERR_BLOCKED_BY_CLIENT: -20,
  ERR_PROXY_CONNECTION_FAILED: -130,
  // PAN-6047 (§5.8): a linked partition's SOCKS proxy and tunnel failures.
  ERR_TUNNEL_CONNECTION_FAILED: -111,
  ERR_SOCKS_CONNECTION_FAILED: -120,
  ERR_SOCKS_CONNECTION_HOST_UNREACHABLE: -121,
  ERR_TIMED_OUT: -7,
  ERR_CONNECTION_CLOSED: -100,
  ERR_CONNECTION_RESET: -101,
  ERR_CONNECTION_REFUSED: -102,
  ERR_NAME_NOT_RESOLVED: -105,
  ERR_INTERNET_DISCONNECTED: -106,
  ERR_ADDRESS_UNREACHABLE: -109,
  ERR_CERT_AUTHORITY_INVALID: -202,
  ERR_EMPTY_RESPONSE: -324,
};

/**
 * What a tab shows for an address the navigation policy blocks (PAN-6042 D-8): the PAC sends
 * it to a dead proxy (ERR_PROXY_CONNECTION_FAILED; the server browser has no other proxy) and
 * `Network.setBlockedURLs` fails it with ERR_BLOCKED_BY_CLIENT.
 */
export const BLOCKED_ADDRESS_MESSAGE = 'Overdeck blocks this address in its browser.';
const BLOCKED_ERRORS = new Set(['ERR_BLOCKED_BY_CLIENT', 'ERR_PROXY_CONNECTION_FAILED']);

export const parseNetError = (errorText: string) => {
  // Names can hold digits, as in ERR_HTTP2_PROTOCOL_ERROR.
  const name = /ERR_[A-Z\d_]+/.exec(errorText)?.[0] ?? errorText;
  const code = NET_ERROR_CODES[name] ?? -2;
  return { description: BLOCKED_ERRORS.has(name) ? BLOCKED_ADDRESS_MESSAGE : name, code };
};
