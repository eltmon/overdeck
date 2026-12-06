/**
 * The supervisor's request gate and route table (PAN-5714).
 *
 * The supervisor listens on 127.0.0.1, so every request a web page in the
 * operator's browser makes to it arrives from a loopback peer. Before this
 * gate, any page could `POST /restart-dashboard` (no-cors) and restart the
 * dashboard, and a DNS-rebinding page could read `/status`. Every request now
 * passes, in order:
 *
 *   1. the cross-site check shared with the dashboard gate
 *      (`src/lib/browser-request-guard.ts`): 403 `cross-site`;
 *   2. the Host check shared with the dashboard gate: 403 `host-not-allowed`;
 *   3. the route table: 404 for anything not declared in `SUPERVISOR_ROUTES`;
 *   4. for a `restart` route, a credential: the internal token
 *      (`x-overdeck-internal-token` or `Authorization: Bearer`), or the
 *      dashboard CSRF token (`x-overdeck-csrf-token`) that a dashboard tab on a
 *      trusted origin holds. Else 401.
 *
 * The route table is the router: `server.ts` dispatches only through it, so a
 * route cannot exist without a declared auth policy.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

import { type BrowserHeaderMap, isAllowedLocalHost, isCrossSiteBrowserRequest } from '../lib/browser-request-guard.js';
import { INTERNAL_TOKEN_HEADER } from '../lib/internal-token.js';

export const CSRF_HEADER = 'x-overdeck-csrf-token';

export type SupervisorRouteId = 'health' | 'status' | 'tts-status' | 'restart-dashboard';

export interface SupervisorRoute {
  method: 'GET' | 'POST';
  path: string;
  id: SupervisorRouteId;
  /** `local`: the cross-site and Host checks only. `restart`: those plus a credential. */
  auth: 'local' | 'restart';
  reason: string;
}

export const SUPERVISOR_ROUTES: ReadonlyArray<SupervisorRoute> = [
  { method: 'GET', path: '/health', id: 'health', auth: 'local', reason: 'liveness probe for the restart announcer, pan diagnose, pan reload and pan doctor; answers only { ok, port, pid, buildCommit }' },
  { method: 'GET', path: '/status', id: 'status', auth: 'local', reason: 'dashboard watchdog state for pan diagnose and the dashboard; no secrets' },
  { method: 'GET', path: '/tts-status', id: 'tts-status', auth: 'local', reason: 'TTS watchdog state; no secrets' },
  {
    method: 'POST',
    path: '/restart-dashboard',
    id: 'restart-dashboard',
    auth: 'restart',
    reason: 'restarts the dashboard: needs the internal token, or the dashboard CSRF token a tab on a trusted origin holds (the Force Restart fallback)',
  },
];

export interface SupervisorGateInput {
  method: string;
  url: string;
  headers: BrowserHeaderMap;
}

export interface SupervisorGateDeps {
  trustedOrigins: readonly string[];
  /** The internal token, or null when none is configured (then no restart credential can match). */
  internalToken: string | null;
  /** The dashboard CSRF token derived from the internal token, or null. */
  csrfToken: string | null;
  env?: NodeJS.ProcessEnv;
}

export type SupervisorGateResult =
  | { kind: 'preflight' }
  | { kind: 'route'; route: SupervisorRoute }
  | { kind: 'reject'; status: 401 | 403 | 404; body: { error: string; code?: string } };

function header(headers: BrowserHeaderMap, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

function tokenEquals(provided: string | undefined, expected: string | null): boolean {
  if (!provided || !expected) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(provided), digest(expected));
}

function bearer(headers: BrowserHeaderMap): string | undefined {
  const [scheme, token] = (header(headers, 'authorization') ?? '').split(/\s+/);
  return scheme?.toLowerCase() === 'bearer' && token ? token : undefined;
}

function hasRestartCredential(headers: BrowserHeaderMap, deps: SupervisorGateDeps): boolean {
  if (tokenEquals(header(headers, INTERNAL_TOKEN_HEADER), deps.internalToken)) return true;
  if (tokenEquals(bearer(headers), deps.internalToken)) return true;
  // A dashboard tab's CSRF token counts only together with one of the dashboard's own origins.
  const origin = header(headers, 'origin')?.trim();
  return origin !== undefined && deps.trustedOrigins.includes(origin) && tokenEquals(header(headers, CSRF_HEADER), deps.csrfToken);
}

export interface SupervisorPlatformOrigins {
  dashboardPort: number;
  dashboardApiPort: number;
  traefikDomain: string;
}

/**
 * The origins the supervisor trusts: localhost and 127.0.0.1 on the
 * dashboard's frontend and API ports, the Traefik domain, and every origin the
 * dashboard itself trusts (`getTrustedOrigins`, passed in).
 */
export function supervisorTrustedOrigins(platform: SupervisorPlatformOrigins, dashboardTrusted: readonly string[]): string[] {
  const ports = [...new Set([platform.dashboardPort, platform.dashboardApiPort])];
  return [...new Set([
    ...ports.flatMap((port) => [`http://localhost:${port}`, `http://127.0.0.1:${port}`]),
    `https://${platform.traefikDomain}`,
    ...dashboardTrusted,
  ])];
}

/**
 * CORS headers for a supervisor response. Only a trusted origin is echoed,
 * and only it may send the CSRF header the Force Restart fallback needs.
 */
export function supervisorCorsHeaders(origin: string | undefined, trusted: readonly string[]): Record<string, string> {
  const headers: Record<string, string> = { 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'content-type' };
  if (origin !== undefined && trusted.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
    headers['Access-Control-Allow-Headers'] = `content-type, ${CSRF_HEADER}`;
  }
  return headers;
}

/** Decide one supervisor request. */
export function supervisorGate(input: SupervisorGateInput, deps: SupervisorGateDeps): SupervisorGateResult {
  if (isCrossSiteBrowserRequest(input.headers, deps.trustedOrigins)) {
    return { kind: 'reject', status: 403, body: { error: 'cross-site request refused', code: 'cross-site' } };
  }
  if (!isAllowedLocalHost(header(input.headers, 'host'), deps.trustedOrigins, deps.env)) {
    return { kind: 'reject', status: 403, body: { error: 'Host not allowed', code: 'host-not-allowed' } };
  }
  if (input.method === 'OPTIONS') return { kind: 'preflight' };
  const path = input.url.split('?', 1)[0];
  const route = SUPERVISOR_ROUTES.find((candidate) => candidate.method === input.method && candidate.path === path);
  if (!route) return { kind: 'reject', status: 404, body: { error: 'not found' } };
  if (route.auth === 'restart' && !hasRestartCredential(input.headers, deps)) {
    return { kind: 'reject', status: 401, body: { error: 'unauthorized' } };
  }
  return { kind: 'route', route };
}
