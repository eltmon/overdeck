/**
 * The dashboard's bind host (PAN-5758). HOST wins when set; the desktop app's embedded
 * server (OVERDECK_MODE=desktop) defaults to loopback; every other dashboard defaults to
 * 0.0.0.0 so the overdeck-traefik container can reach it through the Docker host gateway.
 * Read after loadOverdeckEnv(), so HOST in ~/.overdeck.env is honored.
 */
export const DEFAULT_BIND_HOST = '0.0.0.0';
export const DESKTOP_BIND_HOST = '127.0.0.1';

// '::' is dual-stack in Node (ipv6Only defaults to false), so it accepts IPv4 too.
const WILDCARD_BIND_HOSTS = new Set(['0.0.0.0', '::']);

export function resolveDashboardBindHost(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env['HOST']?.trim();
  if (explicit) return explicit; // empty counts as unset, as in loadOverdeckEnv()
  return env['OVERDECK_MODE'] === 'desktop' ? DESKTOP_BIND_HOST : DEFAULT_BIND_HOST;
}

/** True when a listener bound to `bindHost` accepts connections to `address`. */
export function bindHostAcceptsAddress(bindHost: string, address: string): boolean {
  return WILDCARD_BIND_HOSTS.has(bindHost) || bindHost === address;
}
