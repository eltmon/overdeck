/**
 * Who the managed Traefik container is, as Docker reports it (PAN-5697).
 *
 * A peer on a Docker network is trusted as a local dashboard caller only when
 * it IS the managed `overdeck-traefik` container — never because it merely sits
 * on a host Docker bridge, since every workspace dev stack container does too.
 * Traefik's address is not fixed: it joins every workspace network, and its
 * default route (so the source IP the dashboard sees) moves as networks attach.
 * So the addresses are read from the Docker Engine API, not configured.
 *
 * The API is read over the Docker unix socket (`DOCKER_HOST=unix://…`, else
 * `/var/run/docker.sock`). Container names are unique per Docker daemon, unlike
 * network DNS aliases, which any compose service can claim — so a forward DNS
 * lookup of `overdeck-traefik` is never used as identity.
 *
 * A dashboard running inside a container (an Overdeck dev or UAT stack) never
 * asks: its peers include the stack's own Vite frontend, which proxies the
 * page-host session mint, so it keeps the attached-network rule
 * (`peerIsLocalContainerNetwork` in dashboard-auth.ts).
 *
 * The trust checks that read this are synchronous, so they read a cache.
 * {@link ensureManagedTraefikIdentity} refreshes it and is awaited by every
 * entry point that grants trust (the remote request gate middleware and the
 * workspace wake handler) before the check runs. The cache expires: Docker
 * hands a freed Traefik IP to the next container, so an old address must stop
 * being trusted. Every failure fails closed (no identity ⇒ no peer trust).
 */
import { existsSync } from 'node:fs';
import http from 'node:http';

export const MANAGED_TRAEFIK_CONTAINER = 'overdeck-traefik';

/** The managed Traefik's addresses and the gateways of its networks. */
export interface ManagedTraefikIdentity {
  /** Traefik's own IP on each of its networks — the peers it connects from. */
  readonly addresses: ReadonlySet<string>;
  /** Each network's gateway: the host's own address on that bridge, which is how a local browser reaches Traefik through docker-proxy. */
  readonly gateways: ReadonlySet<string>;
}

/** A cached identity is refreshed once it is this old. */
export const IDENTITY_TTL_MS = 15_000;
/** A cached identity older than this is not trusted at all, even by a check that skipped the refresh. */
export const IDENTITY_MAX_AGE_MS = 60_000;
/** A refresh for an unknown peer runs at most this often, so unknown peers cannot hammer Docker. */
export const MISS_REFRESH_INTERVAL_MS = 2_000;
const DOCKER_TIMEOUT_MS = 1_500;

interface CacheEntry {
  identity: ManagedTraefikIdentity | null;
  fetchedAt: number;
}

let cache: CacheEntry | null = null;
let lastAttemptAt = Number.NEGATIVE_INFINITY;
let inFlight: Promise<void> | null = null;
let warnedUnavailable = false;
/** Test workers set this so a suite that pins no identity never reads the real Docker daemon or resolver (tests/setup.ts). */
const isolatedFromDocker = process.env['OVERDECK_TEST_NO_DOCKER_IDENTITY'] === '1';
let fetchIdentity: () => Promise<ManagedTraefikIdentity | null> = isolatedFromDocker
  ? () => Promise.resolve(null)
  : () => fetchManagedTraefikIdentity();
let now: () => number = () => Date.now();

/** Docker creates /.dockerenv in every container — stable in-container signal. */
let runningInContainer = !isolatedFromDocker && existsSync('/.dockerenv');

/** True when this dashboard runs inside a container; it then judges peers by its attached networks, not by Traefik's identity. */
export function dashboardRunsInContainer(): boolean {
  return runningInContainer;
}

/** The cached identity, or `null` when unknown, unavailable or expired. */
export function managedTraefikIdentity(): ManagedTraefikIdentity | null {
  if (!cache || now() - cache.fetchedAt > IDENTITY_MAX_AGE_MS) return null;
  return cache.identity;
}

function normalizePeer(raw: string | undefined): string {
  if (!raw) return '';
  return raw.startsWith('::ffff:') ? raw.slice('::ffff:'.length) : raw;
}

/**
 * Refresh the cache when `peer` might be Traefik and the cache cannot vouch
 * for it: the cache is past its TTL, or the peer is unknown (Traefik moved).
 * Never rejects, and never waits on Docker for a loopback peer or from
 * inside a container.
 */
export async function ensureManagedTraefikIdentity(peer: string | undefined): Promise<void> {
  const addr = normalizePeer(peer);
  if (addr === '' || addr === '127.0.0.1' || addr === '::1' || runningInContainer) return;
  await refreshDockerIdentity(addr);
}

async function refreshDockerIdentity(addr: string): Promise<void> {
  const t = now();
  const fresh = cache !== null && t - cache.fetchedAt <= IDENTITY_TTL_MS;
  if (fresh && cache?.identity?.addresses.has(addr)) return;
  if (fresh && t - lastAttemptAt < MISS_REFRESH_INTERVAL_MS) return;
  if (!inFlight) {
    lastAttemptAt = t;
    inFlight = fetchIdentity()
      .catch(() => null)
      .then((identity) => {
        cache = { identity, fetchedAt: now() };
        if (identity === null && !warnedUnavailable) {
          warnedUnavailable = true;
          console.warn(`[dashboard-auth] cannot read the ${MANAGED_TRAEFIK_CONTAINER} container from Docker; requests through Traefik need a credential until it is readable (PAN-5697)`);
        }
        if (identity !== null) warnedUnavailable = false;
      })
      .finally(() => { inFlight = null; });
  }
  await inFlight;
}

/** The Docker Engine API unix socket, or `null` when DOCKER_HOST names a non-unix endpoint. */
export function dockerSocketPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const host = env['DOCKER_HOST'];
  if (!host) return '/var/run/docker.sock';
  return host.startsWith('unix://') ? host.slice('unix://'.length) : null;
}

/** Read Traefik's identity from a `GET /containers/<name>/json` body; `null` when it is not running. */
export function parseManagedTraefikInspect(body: unknown): ManagedTraefikIdentity | null {
  const record = body as {
    State?: { Running?: unknown };
    NetworkSettings?: { Networks?: Record<string, { IPAddress?: unknown; GlobalIPv6Address?: unknown; Gateway?: unknown; IPv6Gateway?: unknown } | null> };
  } | null;
  if (!record || record.State?.Running !== true) return null;
  const addresses = new Set<string>();
  const gateways = new Set<string>();
  for (const network of Object.values(record.NetworkSettings?.Networks ?? {})) {
    if (!network) continue;
    for (const value of [network.IPAddress, network.GlobalIPv6Address]) {
      if (typeof value === 'string' && value !== '') addresses.add(value);
    }
    for (const value of [network.Gateway, network.IPv6Gateway]) {
      if (typeof value === 'string' && value !== '') gateways.add(value);
    }
  }
  return addresses.size === 0 ? null : { addresses, gateways };
}

/** One Docker Engine API inspect of the managed Traefik container over the unix socket. */
export function fetchManagedTraefikIdentity(socketPath: string | null = dockerSocketPath()): Promise<ManagedTraefikIdentity | null> {
  if (socketPath === null) return Promise.resolve(null);
  return new Promise((resolve) => {
    const request = http.get(
      { socketPath, path: `/containers/${MANAGED_TRAEFIK_CONTAINER}/json`, timeout: DOCKER_TIMEOUT_MS },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          resolve(null);
          return;
        }
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          try {
            resolve(parseManagedTraefikInspect(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
          } catch {
            resolve(null);
          }
        });
        response.on('error', () => resolve(null));
      },
    );
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(null));
  });
}

/** Tests only: pin the identity (or `null` for "Docker unavailable"), reset the cache, and make every refresh return it unless `fetch` is given. */
export function _setManagedTraefikIdentityForTests(
  identity: ManagedTraefikIdentity | null | undefined,
  options: {
    fetch?: () => Promise<ManagedTraefikIdentity | null>;
    now?: () => number;
    inContainer?: boolean;
  } = {},
): void {
  inFlight = null;
  runningInContainer = options.inContainer ?? false;
  lastAttemptAt = Number.NEGATIVE_INFINITY;
  warnedUnavailable = false;
  now = options.now ?? (() => Date.now());
  fetchIdentity = options.fetch ?? (() => Promise.resolve(identity ?? null));
  cache = identity === undefined ? null : { identity, fetchedAt: now() };
}
