/**
 * Browser-request checks shared by the dashboard's remote request gate and
 * the dashboard supervisor (PAN-5687 F-1 and F-2, PAN-5714).
 *
 * Both servers listen on this machine, so every request a web page in the
 * operator's browser makes to them arrives from a loopback peer. These two
 * checks tell such a request apart from the operator's own dashboard tab:
 *
 * - `isCrossSiteBrowserRequest`: a page on another site (CSRF). Every browser
 *   sends `Origin` on a cross-site POST, and `Sec-Fetch-Site` on the rest.
 * - `isAllowedLocalHost`: a DNS-rebinding page, which reaches this machine
 *   under a domain name the attacker controls.
 *
 * The callers pass their trusted origins, so this module stays free of
 * dashboard-server imports and the supervisor bundle can use it.
 */
import { isIP } from 'node:net';
import { hostname as osHostname } from 'node:os';

import { INTERNAL_TOKEN_HEADER } from './internal-token.js';

export type BrowserHeaderMap = Record<string, string | string[] | undefined>;

function header(headers: BrowserHeaderMap, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

function normalizedOrigin(origin: string): string | null {
  try {
    const url = new URL(origin);
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

/**
 * True when a browser on another site sent this request: an `Origin` that is
 * not trusted (`Origin: null` included), or no `Origin` with
 * `Sec-Fetch-Site: cross-site` or `same-site`. A request carrying
 * `Authorization: Bearer` or the internal-token header is never one: a
 * browser cannot attach either cross-site without a preflight the server does
 * not grant (a cached Basic credential does not count).
 */
export function isCrossSiteBrowserRequest(headers: BrowserHeaderMap, trustedOrigins: readonly string[]): boolean {
  if (/^bearer\s+\S/i.test(header(headers, 'authorization') ?? '')) return false;
  if (header(headers, INTERNAL_TOKEN_HEADER) !== undefined) return false;
  const origin = header(headers, 'origin');
  if (origin !== undefined) {
    const normalized = normalizedOrigin(origin.trim());
    return !(normalized !== null && trustedOrigins.includes(normalized));
  }
  const site = header(headers, 'sec-fetch-site')?.trim().toLowerCase();
  return site === 'cross-site' || site === 'same-site';
}

const DOCKER_HOST_NAMES = new Set(['host.docker.internal', 'gateway.docker.internal']);

/** The hostname part of a `Host` header, lower-cased, without port, IPv6 brackets or a trailing dot. */
export function hostnameOfHostHeader(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end === -1 ? trimmed : trimmed.slice(1, end);
  }
  const colon = trimmed.lastIndexOf(':');
  // A bare IPv6 literal has several colons and no port.
  const name = colon !== -1 && trimmed.indexOf(':') === colon ? trimmed.slice(0, colon) : trimmed;
  return name.replace(/\.$/, '');
}

/**
 * True when `host` names this machine. A DNS-rebinding attack needs a domain
 * name the attacker controls, so allowed are: no `Host`, an IP literal,
 * `localhost` and `*.localhost`, the Docker host names, `*.ts.net` (Tailscale
 * Serve), this machine's hostname (and `<hostname>.local`), the host of any
 * trusted origin, and the comma-separated `OVERDECK_ALLOWED_HOSTS` (a leading
 * `.` matches a suffix).
 */
export function isAllowedLocalHost(
  host: string | undefined,
  trustedOrigins: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (host === undefined || host.trim() === '') return true;
  const name = hostnameOfHostHeader(host);
  if (isIP(name) !== 0) return true;
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  if (DOCKER_HOST_NAMES.has(name) || name.endsWith('.ts.net')) return true;
  const machine = osHostname().toLowerCase();
  if (machine && (name === machine || name === `${machine}.local`)) return true;
  for (const origin of trustedOrigins) {
    try {
      if (new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, '') === name) return true;
    } catch {
      // An unparseable origin never matches.
    }
  }
  for (const raw of (env['OVERDECK_ALLOWED_HOSTS'] ?? '').split(',')) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry.startsWith('.') ? name.endsWith(entry) || name === entry.slice(1) : name === entry) return true;
  }
  return false;
}
