/**
 * The local CLIProxy sidecar's address, as a leaf module with no imports.
 *
 * `cliproxy.ts` re-exports these. Light modules (for example
 * `costs/account-key.ts`) import them from here so they do not load the whole
 * sidecar lifecycle module (PAN-6056).
 */
export const CLIPROXY_HOST = '127.0.0.1';
export const CLIPROXY_PORT = 8317;
export const CLIPROXY_BASE_URL = `http://${CLIPROXY_HOST}:${CLIPROXY_PORT}`;
