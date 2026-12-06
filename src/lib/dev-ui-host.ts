/**
 * The bind host of the `pan dev` UI server (Vite), PAN-6231. It listens on loopback unless
 * something outside this machine's loopback interface has to reach it:
 *   - inside a container, Traefik reaches the UI over the container's network;
 *   - on a host with Traefik enabled, the overdeck-traefik container reaches the UI through
 *     the Docker host gateway (`host.docker.internal:<dashboard.port>`).
 * `OVERDECK_DEV_UI_HOST` overrides both and is used as given.
 *
 * This module has no imports: `vite.config.ts` and `pan dev` both load it.
 */
export const DEV_UI_LOOPBACK_HOST = '127.0.0.1';
export const DEV_UI_ALL_INTERFACES_HOST = '0.0.0.0';

export function resolveDevUiHost(
  env: Record<string, string | undefined>,
  containerMode: boolean,
): string {
  const explicit = env['OVERDECK_DEV_UI_HOST']?.trim();
  if (explicit) return explicit; // empty counts as unset
  return containerMode || env['TRAEFIK_ENABLED'] === 'true' ? DEV_UI_ALL_INTERFACES_HOST : DEV_UI_LOOPBACK_HOST;
}

/** The host a readiness probe on this machine uses to reach a UI server bound to `bindHost`. */
export function devUiProbeHost(bindHost: string): string {
  // '::' is dual-stack in Node, so both wildcards accept a loopback connection.
  if (bindHost === DEV_UI_ALL_INTERFACES_HOST || bindHost === '::') return DEV_UI_LOOPBACK_HOST;
  return bindHost.includes(':') ? `[${bindHost}]` : bindHost;
}
