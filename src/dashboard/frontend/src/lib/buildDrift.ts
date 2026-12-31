/**
 * PAN-5236 — does this tab run older frontend code than its server?
 * Bundle commit: __OVERDECK_FRONTEND_BUILD_COMMIT__ (vite.config.ts, build only).
 * Server commit: GET /api/health `buildCommit`, fetched on each stream rising
 * edge of the connection store. A failed read is repeated every 5 s while the
 * stream is live, until one is answered (PAN-8257). The same answer names the
 * machine's HTTPS address for `HttpsAddressBanner` (PAN-7515).
 */
import { create } from 'zustand';
import { useConnectionState } from './connectionState';

declare const __OVERDECK_FRONTEND_BUILD_COMMIT__: string | null | undefined;

export function bundleBuildCommit(): string | null {
  return typeof __OVERDECK_FRONTEND_BUILD_COMMIT__ === 'string' && __OVERDECK_FRONTEND_BUILD_COMMIT__.length > 0
    ? __OVERDECK_FRONTEND_BUILD_COMMIT__
    : null;
}

export function isBuildDrift(bundle: string | null, server: string | null): boolean {
  return bundle !== null && server !== null && bundle.length > 0 && server.length > 0 && bundle !== server;
}

export const BUILD_DRIFT_FETCH_TIMEOUT_MS = 3_000;
/** Keep it at 4 s or more: `tests/pan-7440-first-paint.spec.ts` allows no repeated request during the page start. */
export const BUILD_DRIFT_RETRY_DELAY_MS = 5_000;

type ServerHealth = { ok: true; commit: string | null; secureUrl: string | null } | { ok: false };

const textOrNull = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

export async function fetchServerBuildCommit(fetchImpl: typeof fetch = fetch): Promise<ServerHealth> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<{ ok: false }>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ ok: false });
    }, BUILD_DRIFT_FETCH_TIMEOUT_MS);
  });
  const probe = (async (): Promise<ServerHealth> => {
    try {
      const res = await fetchImpl('/api/health', { signal: controller.signal, cache: 'no-store' });
      const body: unknown = await res.json();
      if (typeof body !== 'object' || body === null) return { ok: false };
      const { buildCommit, secureUrl } = body as { buildCommit?: unknown; secureUrl?: unknown };
      return { ok: true, commit: textOrNull(buildCommit), secureUrl: textOrNull(secureUrl) };
    } catch {
      return { ok: false };
    }
  })();
  try {
    return await Promise.race([probe, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

interface BuildDriftStore {
  serverCommit: string | null;
  /** The machine's HTTPS address; null when there is none, or before the first answer. */
  secureUrl: string | null;
}

export const useBuildDrift = create<BuildDriftStore>(() => ({ serverCommit: null, secureUrl: null }));

export const RELOADED_FOR_KEY = 'overdeck.build-drift.reloaded-for';

export function markReloadedFor(serverCommit: string): void {
  try {
    sessionStorage.setItem(RELOADED_FOR_KEY, serverCommit);
  } catch {
    // Storage unavailable
  }
}

export function reloadAlreadyTriedFor(serverCommit: string | null): boolean {
  if (serverCommit === null) return false;
  try {
    return sessionStorage.getItem(RELOADED_FOR_KEY) === serverCommit;
  } catch {
    return false;
  }
}

export function startBuildDriftWatch(fetchImpl: typeof fetch = fetch): () => void {
  let disposed = false;
  let inFlight = false;
  let pending = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const check = async () => {
    if (disposed) return;
    if (inFlight) {
      // A rising edge arrived mid-check: run once more right after this one
      // finishes, so that edge's reconnect is not silently dropped.
      pending = true;
      return;
    }
    clearTimeout(retryTimer);
    inFlight = true;
    let failed = false;
    try {
      const result = await fetchServerBuildCommit(fetchImpl);
      if (disposed) return;
      if (result.ok) {
        useBuildDrift.setState({ serverCommit: result.commit, secureUrl: result.secureUrl });
      } else {
        failed = true;
      }
    } finally {
      inFlight = false;
      if (pending && !disposed) {
        pending = false;
        void check();
      } else if (failed && !disposed && useConnectionState.getState().streamLive) {
        retryTimer = setTimeout(() => void check(), BUILD_DRIFT_RETRY_DELAY_MS);
      }
    }
  };

  if (useConnectionState.getState().streamLive) {
    void check();
  }

  const unsubscribe = useConnectionState.subscribe((s, prev) => {
    if (s.streamLive && !prev.streamLive) void check();
    else if (!s.streamLive) clearTimeout(retryTimer);
  });

  return () => {
    disposed = true;
    clearTimeout(retryTimer);
    unsubscribe();
  };
}
