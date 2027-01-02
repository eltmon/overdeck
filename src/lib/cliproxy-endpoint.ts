/**
 * The local CLIProxy sidecar's address, as a leaf module with no imports.
 *
 * `cliproxy.ts` re-exports these. Light modules (for example
 * `costs/account-key.ts`) import them from here so they do not load the whole
 * sidecar lifecycle module (PAN-6056).
 */
export const CLIPROXY_HOST = '127.0.0.1';

/**
 * A trial of the first day (PAN-8467) has a CLIProxy and a port of its own, because a stop ends whatever listens on
 * the port. Without a number it gets port 0, where nothing listens, and never the port of the person.
 */
export function cliproxyPort(env: NodeJS.ProcessEnv = process.env): number {
  return env.OVERDECK_TRIAL ? Number(env.OVERDECK_TRIAL_CLIPROXY_PORT) || 0 : 8317;
}

export const CLIPROXY_PORT = cliproxyPort();
export const CLIPROXY_BASE_URL = `http://${CLIPROXY_HOST}:${CLIPROXY_PORT}`;
