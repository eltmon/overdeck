/**
 * Saved passwords (PAN-6046, PRD WI-18, §5.7): fetchers and TanStack Query hooks over the
 * `/api/browser/passwords` routes. Reads use `fetchWithTimeout`; writes take a dashboard session and
 * the mutation headers first. A refusal becomes a `BrowserPasswordsRouteError` carrying the route's
 * error code (`reauth_required`, `passwords_unavailable`, `duplicate`, …), its message and any extra
 * fields (`reason`, `method`, `retryAfterSeconds`). Every write invalidates the profile's entries.
 *
 * Only `useRevealPassword` ever receives a password or note (D-9); callers hide it again after 30 s.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  BrowserPasswordEntrySummary,
  BrowserPasswordImportSummary,
  BrowserPasswordsStatus,
} from '@overdeck/contracts';
import { fetchWithTimeout } from './apiFetch';
import { dashboardMutationJsonHeaders, ensureDashboardSession } from './wsTransport';

export const BROWSER_PASSWORDS_STATUS_KEY = ['browser', 'passwords', 'status'] as const;
export const BROWSER_PASSWORD_IMPORT_SOURCES_KEY = ['browser', 'passwords', 'import-sources'] as const;
export const browserPasswordEntriesKey = (profileId: string) => ['browser', 'passwords', 'entries', profileId] as const;

/** A password route answered with a refusal. */
export class BrowserPasswordsRouteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'BrowserPasswordsRouteError';
  }
}

export interface BrowserPasswordEntryList {
  readonly entries: BrowserPasswordEntrySummary[];
  readonly neverOrigins: string[];
}

export interface BrowserPasswordImportSourceList {
  readonly machine: string;
  readonly sources: ReadonlyArray<{
    readonly sourceId: string;
    readonly name: string;
    readonly profiles: ReadonlyArray<{ readonly directory: string; readonly name: string }>;
  }>;
}

export interface BrowserPasswordImportResult {
  readonly ok: true;
  readonly summary: BrowserPasswordImportSummary;
}

async function answer<T>(res: Response): Promise<T> {
  if (res.ok) return (res.status === 204 ? undefined : await res.json()) as T;
  const body = (await res.json().catch(() => null)) as ({ error?: string; message?: string } & Record<string, unknown>) | null;
  const { error, message, ...extra } = body ?? {};
  throw new BrowserPasswordsRouteError(
    res.status,
    typeof error === 'string' ? error : 'error',
    typeof message === 'string' ? message : `The request failed (HTTP ${res.status}).`,
    extra,
  );
}

async function read<T>(path: string): Promise<T> {
  await ensureDashboardSession();
  return answer<T>(await fetchWithTimeout(path, { credentials: 'include' }));
}

async function send<T>(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
  await ensureDashboardSession();
  const res = await fetchWithTimeout(path, {
    method,
    credentials: 'include',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(body ?? {}),
    // A re-auth runs the server's password check, which may take a few seconds.
    timeoutMs: 30_000,
  });
  return answer<T>(res);
}

const profilePath = (profileId: string) => `/api/browser/passwords/${encodeURIComponent(profileId)}`;
const entryPath = (profileId: string, entryId: string) => `${profilePath(profileId)}/entries/${encodeURIComponent(entryId)}`;

export const fetchBrowserPasswordsStatus = () => read<BrowserPasswordsStatus>('/api/browser/passwords/status');
export const fetchBrowserPasswordEntries = (profileId: string) => read<BrowserPasswordEntryList>(`${profilePath(profileId)}/entries`);
export const fetchPasswordImportSources = () => read<BrowserPasswordImportSourceList>('/api/browser/passwords/import/sources');

export interface BrowserPasswordEntryInput {
  readonly site: string;
  readonly username: string;
  readonly password: string;
  readonly note: string;
}

export type BrowserPasswordEntryEdit = Partial<BrowserPasswordEntryInput>;

export interface BrowserPasswordReauthInput {
  readonly password: string;
  readonly purpose: 'reveal' | 'fill';
  readonly tabId?: string;
}

export const reauthBrowserPasswords = (input: BrowserPasswordReauthInput) =>
  send<{ ok: true; fillTicket?: string }>('POST', '/api/browser/passwords/reauth', input);

export function useBrowserPasswordsStatus(enabled = true) {
  return useQuery({ queryKey: BROWSER_PASSWORDS_STATUS_KEY, queryFn: fetchBrowserPasswordsStatus, staleTime: 30_000, enabled });
}

export function useBrowserPasswordEntries(profileId: string, enabled = true) {
  return useQuery({
    queryKey: browserPasswordEntriesKey(profileId),
    queryFn: () => fetchBrowserPasswordEntries(profileId),
    enabled,
  });
}

export function usePasswordImportSources(enabled = true) {
  return useQuery({ queryKey: BROWSER_PASSWORD_IMPORT_SOURCES_KEY, queryFn: fetchPasswordImportSources, staleTime: 60_000, enabled });
}

/** A mutation that refreshes the profile's entries when it succeeds. */
function useEntriesMutation<I, O>(profileId: string, run: (input: I) => Promise<O>) {
  const queryClient = useQueryClient();
  return useMutation<O, BrowserPasswordsRouteError, I>({
    mutationFn: run,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: browserPasswordEntriesKey(profileId) }),
  });
}

export const useAddPassword = (profileId: string) =>
  useEntriesMutation(profileId, (input: BrowserPasswordEntryInput) =>
    send<BrowserPasswordEntrySummary>('POST', `${profilePath(profileId)}/entries`, input),
  );

export const useEditPassword = (profileId: string) =>
  useEntriesMutation(profileId, (input: { readonly entryId: string; readonly edit: BrowserPasswordEntryEdit }) =>
    send<BrowserPasswordEntrySummary>('PUT', entryPath(profileId, input.entryId), input.edit),
  );

export const useDeletePassword = (profileId: string) =>
  useEntriesMutation(profileId, (entryId: string) => send<void>('DELETE', entryPath(profileId, entryId)));

export const useDeleteAllPasswords = (profileId: string) =>
  useEntriesMutation(profileId, () => send<{ deleted: number }>('DELETE', `${profilePath(profileId)}/entries`));

export const useRemoveNeverOrigin = (profileId: string) =>
  useEntriesMutation(profileId, (origin: string) =>
    send<void>('DELETE', `${profilePath(profileId)}/never?origin=${encodeURIComponent(origin)}`),
  );

export const useImportBrowserPasswords = (profileId: string) =>
  useEntriesMutation(profileId, (input: { readonly sourceId: string; readonly profileDirectory: string }) =>
    send<BrowserPasswordImportResult>('POST', `${profilePath(profileId)}/import/browser`, input),
  );

export const useImportCsvPasswords = (profileId: string) =>
  useEntriesMutation(profileId, (input: { readonly fileName: string; readonly text: string }) =>
    send<BrowserPasswordImportResult>('POST', `${profilePath(profileId)}/import/csv`, input),
  );

/** Asks the server to check the system password; any success starts the 5-minute grace. */
export function useReauthBrowserPasswords() {
  return useMutation<{ ok: true; fillTicket?: string }, BrowserPasswordsRouteError, BrowserPasswordReauthInput>({
    mutationFn: reauthBrowserPasswords,
  });
}

/** The one password-bearing answer (D-9); `reauth_required` means: ask for the system password, then retry. */
export function useRevealPassword(profileId: string) {
  return useMutation<{ password: string; note: string }, BrowserPasswordsRouteError, string>({
    mutationFn: (entryId) => send('POST', `${entryPath(profileId, entryId)}/reveal`, {}),
  });
}
