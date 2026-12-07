/**
 * Cookie import (PAN-6045, PRD §5.12, §5.14): fetchers and TanStack Query hooks over the
 * cookie-import routes. Reads use `fetchWithTimeout`; writes take a dashboard session and the
 * mutation headers first. A refusal becomes a `CookieImportRouteError` carrying the route's
 * failure reason and approved copy, which the wizard turns into its wait, blocked or inline step.
 * Answers hold counts and domain names only, never a cookie value.
 */
import { useQuery } from '@tanstack/react-query';
import type {
  BrowserCookieImportCheck,
  BrowserCookieImportCheckInput,
  BrowserCookieImportRunStatus,
  BrowserCookieImportSourceList,
  BrowserCookieImportTarget,
} from '@overdeck/contracts';
import { fetchWithTimeout } from './apiFetch';
import { dashboardMutationJsonHeaders, ensureDashboardSession } from './wsTransport';

export const COOKIE_IMPORT_SOURCES_KEY = ['browser', 'cookie-import', 'sources'] as const;
export const cookieImportStatusKey = (checkId: string) => ['browser', 'cookie-import', 'status', checkId] as const;
/** How often the progress step reads the run status while it runs. */
export const COOKIE_IMPORT_POLL_MS = 250;

/** A cookie-import route answered with a refusal. */
export class CookieImportRouteError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    readonly title: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'CookieImportRouteError';
  }
}

async function answer<T>(res: Response): Promise<T> {
  if (res.ok) return (res.status === 204 ? undefined : await res.json()) as T;
  const body = (await res.json().catch(() => null)) as { reason?: string; title?: string | null; message?: string; error?: string } | null;
  throw new CookieImportRouteError(
    res.status,
    body?.reason ?? body?.error ?? 'error',
    body?.title ?? null,
    body?.message ?? `The cookie import failed (HTTP ${res.status}).`,
  );
}

async function read<T>(path: string): Promise<T> {
  await ensureDashboardSession();
  return answer<T>(await fetchWithTimeout(path, { credentials: 'include' }));
}

/**
 * A check can wait on the person: macOS gives the Keychain prompt 30 s and the Linux keyring
 * prompt waits up to 60 s, so it gets longer than the default 20 s before the client gives up.
 */
export const COOKIE_IMPORT_CHECK_TIMEOUT_MS = 90_000;

async function post<T>(path: string, body: unknown, timeoutMs?: number): Promise<T> {
  await ensureDashboardSession();
  const res = await fetchWithTimeout(path, {
    method: 'POST',
    credentials: 'include',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(body ?? {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  return answer<T>(res);
}

const checkPath = (checkId: string) => `/api/browser/cookie-import/${encodeURIComponent(checkId)}`;

export const fetchCookieImportSources = () => read<BrowserCookieImportSourceList>('/api/browser/cookie-import/sources');
export const checkCookieImport = (input: BrowserCookieImportCheckInput) =>
  post<BrowserCookieImportCheck>('/api/browser/cookie-import/check', input, COOKIE_IMPORT_CHECK_TIMEOUT_MS);
export const runCookieImport = (checkId: string, target: BrowserCookieImportTarget) =>
  post<BrowserCookieImportRunStatus>(`${checkPath(checkId)}/run`, { target });
export const fetchCookieImportStatus = (checkId: string) => read<BrowserCookieImportRunStatus>(checkPath(checkId));
export const openFullDiskAccessSettings = () => post<void>('/api/browser/cookie-import/open-full-disk-access', {});

export function useCookieImportSources(enabled = true) {
  return useQuery({
    queryKey: COOKIE_IMPORT_SOURCES_KEY,
    queryFn: fetchCookieImportSources,
    staleTime: 60_000,
    enabled,
  });
}

/** The run status, read every 250 ms while it runs and never again once it has finished. */
export function useCookieImportStatus(checkId: string, initial: BrowserCookieImportRunStatus) {
  return useQuery({
    queryKey: cookieImportStatusKey(checkId),
    queryFn: () => fetchCookieImportStatus(checkId),
    initialData: initial,
    refetchInterval: (query) => (query.state.data?.state === 'running' ? COOKIE_IMPORT_POLL_MS : false),
  });
}
