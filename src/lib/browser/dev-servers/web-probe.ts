/**
 * Web probe for dev-server discovery (PAN-6047 WI-2, D-15).
 *
 * A listener is listed only if `GET http://<connectHost>:<port>/` answers with any HTTP status
 * within {@link WEB_PROBE_TIMEOUT_MS}. Redirects are not followed. Results are cached for
 * {@link WEB_PROBE_CACHE_TTL_MS} per host and port. This keeps databases and language servers,
 * which hold ports but do not speak HTTP, out of the list.
 *
 * The timeout uses `AbortController` + `setTimeout`, so tests drive it with fake timers.
 */
export const WEB_PROBE_TIMEOUT_MS = 1_000;
export const WEB_PROBE_CACHE_TTL_MS = 15_000;

/** Sends one GET and resolves with its HTTP status; rejects when nothing answers. */
export type WebProbeRequest = (url: string, signal: AbortSignal) => Promise<number>;

export interface WebProbeDeps {
  readonly request?: WebProbeRequest;
  readonly now?: () => number;
}

export interface WebProbe {
  isWeb(host: string, port: number): Promise<boolean>;
}

const defaultRequest: WebProbeRequest = async (url, signal) => {
  const response = await fetch(url, { method: 'GET', redirect: 'manual', signal });
  await response.body?.cancel().catch(() => undefined);
  return response.status;
};

/** The address to connect to for a listener's bound host: wildcards connect over loopback. */
export function connectHostFor(host: string): string {
  if (host === '0.0.0.0' || host === '*') return '127.0.0.1';
  if (host === '::') return '::1';
  return host;
}

export function probeUrl(host: string, port: number): string {
  const connect = connectHostFor(host);
  return `http://${connect.includes(':') ? `[${connect}]` : connect}:${port}/`;
}

export function createWebProbe(deps: WebProbeDeps = {}): WebProbe {
  const request = deps.request ?? defaultRequest;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { readonly isWeb: boolean; readonly expiresAt: number }>();

  const probe = async (url: string): Promise<boolean> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEB_PROBE_TIMEOUT_MS);
    try {
      const timedOut = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('web probe timed out')), { once: true });
      });
      const status = await Promise.race([request(url, controller.signal), timedOut]);
      return Number.isInteger(status) && status > 0;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };

  return {
    async isWeb(host, port) {
      const url = probeUrl(host, port);
      const cached = cache.get(url);
      if (cached !== undefined && cached.expiresAt > now()) return cached.isWeb;
      const isWeb = await probe(url);
      cache.set(url, { isWeb, expiresAt: now() + WEB_PROBE_CACHE_TTL_MS });
      return isWeb;
    },
  };
}
