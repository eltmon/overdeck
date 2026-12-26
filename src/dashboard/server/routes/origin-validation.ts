import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';
import type { HttpServerRequest } from 'effect/unstable/http';

import { ACCESS_TOKEN_PREFIX } from '../../../lib/access-tokens.js';
import { getInternalToken, INTERNAL_TOKEN_HEADER } from '../../../lib/internal-token.js';
import { readSavedTrustedOriginsSync } from '../../../lib/remote-access/trusted-origins.js';

export type HeaderMap = Record<string, string | string[] | undefined>;

/** The dev UI port when DASHBOARD_PORT is unset (the `dashboard.port` default). */
const DEFAULT_DEV_UI_PORT = 3010;

let cachedTrustedOrigins: string[] | undefined;
let cachedHttpsOrigin: { readonly origin: string | null } | undefined;

function addTrustedOrigin(origins: Set<string>, raw: string | undefined): void {
  if (!raw) return;
  const normalized = normalizeOrigin(raw.trim());
  if (normalized) origins.add(normalized);
}

interface TraefikYamlConfig {
  enabled: boolean;
  domain: string;
}

/**
 * Last-resort origin config for launches that carry no origin env at all
 * (manual `node dist/...`, ad-hoc re-exec). `pan up` builds its launch env from
 * this same config.yaml, so reading it here keeps every launch path trusting the
 * same Traefik domain instead of 403ing /ws/* into a "Reconnecting" loop.
 */
function readTraefikConfigFromYaml(): TraefikYamlConfig | null {
  try {
    const home = process.env['OVERDECK_HOME'] || join(homedir(), '.overdeck');
    const configPath = join(home, 'config.yaml');
    if (!existsSync(configPath)) return null;
    const parsed = yaml.load(readFileSync(configPath, 'utf8')) as
      | { traefik?: { enabled?: unknown; domain?: unknown } }
      | null
      | undefined;
    const traefik = parsed?.traefik;
    if (!traefik || typeof traefik !== 'object') return null;
    if (typeof traefik.domain !== 'string' || traefik.domain.trim() === '') return null;
    return { enabled: traefik.enabled === true, domain: traefik.domain.trim() };
  } catch {
    return null; // unreadable/invalid config → env-only behavior, same as before
  }
}

/**
 * This machine's HTTPS address for the dashboard (`https://overdeck.localhost`
 * by default), or null when Traefik is off. `/api/health` reports it so a page
 * opened over plain HTTP can offer it (PAN-7164).
 */
export function localHttpsOrigin(): string | null {
  // Cached like the trusted origins: `/api/health` is polled, and the fallback reads config.yaml.
  return (cachedHttpsOrigin ??= { origin: readLocalHttpsOrigin() }).origin;
}

function readLocalHttpsOrigin(): string | null {
  const traefikDomain = process.env['OVERDECK_TRAEFIK_DOMAIN'] ?? process.env['TRAEFIK_DOMAIN'];
  if (process.env['OVERDECK_TRAEFIK_ENABLED'] === '1' && traefikDomain) return `https://${traefikDomain}`;

  // Bare-launch fallback: when the launcher provided NO origin configuration at
  // all, trust the domain from the operator's config.yaml. Any explicit env
  // (even an explicit disable) wins over the file.
  const hasEnvOriginConfig =
    process.env['OVERDECK_TRAEFIK_ENABLED'] !== undefined ||
    traefikDomain !== undefined ||
    process.env['OVERDECK_TRUSTED_ORIGINS'] !== undefined;
  if (hasEnvOriginConfig) return null;
  const fromYaml = readTraefikConfigFromYaml();
  return fromYaml?.enabled ? `https://${fromYaml.domain}` : null;
}

export function getTrustedOrigins(): string[] {
  if (cachedTrustedOrigins !== undefined) {
    return cachedTrustedOrigins;
  }
  const port = parseInt(process.env['API_PORT'] ?? process.env['PORT'] ?? '3011', 10);
  const dashboardUrl = process.env['DASHBOARD_URL'] ?? `http://localhost:${port}`;
  const origins = new Set<string>();
  addTrustedOrigin(origins, dashboardUrl);
  addTrustedOrigin(origins, `http://localhost:${port}`);
  addTrustedOrigin(origins, `http://127.0.0.1:${port}`);
  // PAN-6231: only a development API (`pan dev`) has the dev UI in front of it, so only
  // that API trusts the dev UI origin. `pan dev` passes the UI port as DASHBOARD_PORT.
  if (process.env['OVERDECK_MODE'] === 'development') {
    const devUiPort = parseInt(process.env['DASHBOARD_PORT'] ?? String(DEFAULT_DEV_UI_PORT), 10);
    if (Number.isInteger(devUiPort) && devUiPort > 0) {
      addTrustedOrigin(origins, `http://localhost:${devUiPort}`);
      addTrustedOrigin(origins, `http://127.0.0.1:${devUiPort}`);
    }
  }

  const trustedOrigins = process.env['OVERDECK_TRUSTED_ORIGINS'];
  for (const origin of trustedOrigins?.split(',') ?? []) {
    addTrustedOrigin(origins, origin);
  }

  addTrustedOrigin(origins, localHttpsOrigin() ?? undefined);

  // PAN-4445 D-4: origins saved from Settings → Anywhere apply in every launch mode.
  for (const origin of readSavedTrustedOriginsSync()) {
    addTrustedOrigin(origins, origin);
  }

  if (process.env['NODE_ENV'] === 'development') {
    addTrustedOrigin(origins, 'http://localhost:3000');
    addTrustedOrigin(origins, 'http://127.0.0.1:3000');
  }
  cachedTrustedOrigins = Array.from(origins);
  return cachedTrustedOrigins;
}

export function normalizeOrigin(origin: string): string | null {
  try {
    const url = new URL(origin);
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

export function getHeaderFromMap(headers: HeaderMap, name: string): string | undefined {
  const direct = headers[name];
  if (Array.isArray(direct)) return direct[0];
  if (direct) return direct;

  const lowerName = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lowerName) continue;
    return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

/** True when the request carries `Authorization: Bearer odk_…` (the prefix only; the gate authenticates it). */
function hasAccessTokenBearer(headers: HeaderMap): boolean {
  const [scheme, token] = (getHeaderFromMap(headers, 'authorization') ?? '').split(/\s+/);
  return scheme?.toLowerCase() === 'bearer' && !!token && token.startsWith(ACCESS_TOKEN_PREFIX);
}

export function validateOriginHeaders(
  headers: HeaderMap,
  method: string,
): { ok: true } | { ok: false; error: string } {
  const origin = getHeaderFromMap(headers, 'origin');
  const referer = getHeaderFromMap(headers, 'referer');
  const trusted = getTrustedOrigins();

  if (!origin && !referer) {
    const upperMethod = method.toUpperCase();
    if (upperMethod === 'GET' || upperMethod === 'HEAD') {
      return { ok: true };
    }
    // PAN-2351 FR-9: a programmatic client sending `Authorization: Bearer odk_…`
    // has no Origin. A browser cannot attach an Authorization header to a
    // cross-site request without a CORS preflight the server does not grant,
    // and the remote request gate has already authenticated the token.
    if (hasAccessTokenBearer(headers)) return { ok: true };
    // PAN-6087: the CLI (`callDashboard`) sends the internal token and no Origin. As with the
    // bearer above, a cross-site page cannot attach the header without a preflight.
    if (hasInternalToken(headers)) return { ok: true };
    return { ok: false, error: 'Missing origin' };
  }

  if (origin) {
    const normalized = normalizeOrigin(origin);
    if (normalized && trusted.includes(normalized)) {
      return { ok: true };
    }
    return { ok: false, error: 'Invalid origin' };
  }

  if (!referer) {
    return { ok: false, error: 'Invalid referer' };
  }
  const normalized = normalizeOrigin(referer);
  if (normalized && trusted.includes(normalized)) {
    return { ok: true };
  }
  return { ok: false, error: 'Invalid referer' };
}

export function validateOrigin(
  request: HttpServerRequest.HttpServerRequest,
): { ok: true } | { ok: false; error: string } {
  return validateOriginHeaders(request.headers as HeaderMap, request.method);
}

/** Drop the cached list so the next call re-reads the saved origins (PAN-4445 FR-3). */
export function invalidateTrustedOriginsCache(): void {
  cachedTrustedOrigins = undefined;
  cachedHttpsOrigin = undefined;
}

export function _resetTrustedOriginsForTests(): void {
  invalidateTrustedOriginsCache();
}

/**
 * Origin trust check used by raw WebSocket upgrade paths (autopreso, voice).
 * Only explicitly configured dashboard origins are trusted; the request Host
 * header is attacker-controlled and must not influence this decision.
 */
export function isTrustedOriginForHost(
  origin: string | undefined,
  _host: string | string[] | undefined,
): boolean {
  if (!origin) return false;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  return getTrustedOrigins().includes(normalized);
}

/**
 * PAN-5925: whether a request carries the dashboard's internal token, as
 * Overdeck's own in-process callers (deacon-lite's `requestReviewThroughRoute`)
 * send it. A constant-time compare.
 */
export function hasInternalToken(headers: HeaderMap): boolean {
  const expected = getInternalToken();
  const provided = getHeaderFromMap(headers, INTERNAL_TOKEN_HEADER);
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
