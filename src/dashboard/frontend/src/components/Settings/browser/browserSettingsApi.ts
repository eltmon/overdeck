/**
 * Settings → Browser data (PAN-6044, PRD §5.15): TanStack Query hooks over the browser profile
 * and site-settings routes. Reads use `fetchWithTimeout`; writes take a dashboard session and
 * the mutation headers first. A route error becomes a `BrowserRouteError` carrying the route's
 * code and message, so a form shows the message under its field.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  BrowserAppearance,
  BrowserGeneralSettings,
  BrowserIdentityMode,
  BrowserNetworkSettings,
  BrowserProfileBindingScope,
  BrowserProfileList,
  BrowserProfileScope,
  BrowserProfileView,
  BrowserRecordingFrameRate,
  BrowserSitePermission,
  BrowserSiteSettings,
} from '@overdeck/contracts';
import { fetchWithTimeout } from '../../../lib/apiFetch';
import { dashboardMutationJsonHeaders, ensureDashboardSession } from '../../../lib/wsTransport';

export const BROWSER_PROFILES_KEY = ['browser', 'profiles'] as const;
export const BROWSER_SETTINGS_KEY = ['browser', 'settings'] as const;
export const browserSitesKey = (profileId: string) => ['browser', 'sites', profileId] as const;

/** `GET /api/browser/settings`; PAN-6039 adds the General settings and the engine's executable. */
export interface BrowserSettingsView extends BrowserGeneralSettings {
  readonly defaultProfileId: string;
  readonly scope: BrowserProfileScope;
  readonly identity: BrowserIdentityMode;
  /** Absolute path of an external Chromium, or null for the bundled engine. */
  readonly executable: string | null;
  /** PAN-6047: `browser.network`; a write sends any subset of its fields. */
  readonly network?: BrowserNetworkSettings;
  // PAN-6052: Agents & memory → Captures.
  readonly captureRetentionDays: number;
  readonly recordingFrameRate: BrowserRecordingFrameRate;
  readonly recordingShowInput: boolean;
  /** PAN-6050 D-20: Settings → Browser → Desktop app (older servers omit it). */
  readonly desktop?: BrowserDesktopSettingsView;
}

/** PAN-6050 D-20: the desktop app's settings and the preview tunnel's effective switch. */
export interface BrowserDesktopSettingsView {
  readonly nativeRender: boolean;
  readonly previewTunnel: boolean;
  /** True when the managed policy decides the tunnel. */
  readonly previewTunnelLocked: boolean;
  /** Why the tunnel is off, or null when it is on. */
  readonly previewTunnelReason: string | null;
  /** The server's platform (the default-browser note depends on it). */
  readonly platform: string;
}

/** What `PUT /api/browser/settings` takes: any settings, and any subset of `network` (PAN-6047). */
export type BrowserSettingsWrite = Partial<Omit<BrowserSettingsView, 'network' | 'desktop'>> & {
  readonly desktop?: { readonly nativeRender?: boolean; readonly previewTunnel?: boolean };
  readonly network?: Partial<Omit<BrowserNetworkSettings, 'upstreamProxy'>> & {
    readonly upstreamProxy?: Partial<BrowserNetworkSettings['upstreamProxy']>;
  };
};

/** A browser route answered with an error. */
export class BrowserRouteError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BrowserRouteError';
  }
}

async function answer<T>(res: Response, fallback: string): Promise<T> {
  if (res.ok) return (res.status === 204 ? Promise.resolve(undefined) : res.json()) as Promise<T>;
  const body = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
  throw new BrowserRouteError(body?.error ?? 'error', body?.message ?? body?.error ?? `${fallback} (HTTP ${res.status})`);
}

/** A browser route read; PAN-6048 extensionsApi.ts shares it. */
export async function read<T>(path: string, fallback: string): Promise<T> {
  await ensureDashboardSession();
  return answer<T>(await fetchWithTimeout(path, { credentials: 'include' }), fallback);
}

/** A browser route write; PAN-6048 extensionsApi.ts shares it. */
export async function write<T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body: unknown, fallback: string): Promise<T> {
  await ensureDashboardSession();
  const res = await fetchWithTimeout(path, {
    method,
    credentials: 'include',
    headers: await dashboardMutationJsonHeaders(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return answer<T>(res, fallback);
}

const profilePath = (profileId: string, verb?: string) =>
  `/api/browser/profiles/${encodeURIComponent(profileId)}${verb ? `/${verb}` : ''}`;

export function useBrowserProfiles() {
  return useQuery({
    queryKey: BROWSER_PROFILES_KEY,
    queryFn: () => read<BrowserProfileList>('/api/browser/profiles', 'Could not load browser profiles'),
  });
}

export function useBrowserSettings() {
  return useQuery({
    queryKey: BROWSER_SETTINGS_KEY,
    queryFn: () => read<BrowserSettingsView>('/api/browser/settings', 'Could not load browser settings'),
  });
}

export function useBrowserSites(profileId: string) {
  return useQuery({
    queryKey: browserSitesKey(profileId),
    queryFn: () =>
      read<BrowserSiteSettings>(`/api/browser/sites?profile=${encodeURIComponent(profileId)}`, 'Could not load site settings'),
  });
}

/** Refreshes everything a browser settings write can change. */
function useInvalidateBrowser() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: ['browser'] });
}

export function useCreateBrowserProfile() {
  const invalidate = useInvalidateBrowser();
  return useMutation({
    mutationFn: (input: { name: string; bindTo?: BrowserProfileBindingScope }) =>
      write<BrowserProfileView>('POST', '/api/browser/profiles', input, 'Could not create the profile'),
    onSuccess: invalidate,
  });
}

export function useRenameBrowserProfile() {
  const invalidate = useInvalidateBrowser();
  return useMutation({
    mutationFn: (input: { profileId: string; name: string }) =>
      write<BrowserProfileView>('PATCH', profilePath(input.profileId), { name: input.name }, 'Could not rename the profile'),
    onSuccess: invalidate,
  });
}

export function useDeleteBrowserProfile() {
  const invalidate = useInvalidateBrowser();
  return useMutation({
    mutationFn: (profileId: string) => write<{ closedTabs: number }>('DELETE', profilePath(profileId), undefined, 'Could not delete the profile'),
    onSuccess: invalidate,
  });
}

export function useClearBrowserCookies() {
  const invalidate = useInvalidateBrowser();
  return useMutation({
    mutationFn: (input: { profileId: string; scope: 'all' | 'google' }) =>
      write<{ removed: number; reloadedTabs: number }>(
        'POST',
        profilePath(input.profileId, 'clear-cookies'),
        { scope: input.scope },
        'Could not clear cookies',
      ),
    onSuccess: invalidate,
  });
}

export function useWriteBrowserSettings() {
  const invalidate = useInvalidateBrowser();
  return useMutation({
    mutationFn: (input: BrowserSettingsWrite) =>
      write<BrowserSettingsView>('PUT', '/api/browser/settings', input, 'Could not save browser settings'),
    onSuccess: invalidate,
  });
}

export function useSetSitePermission() {
  const invalidate = useInvalidateBrowser();
  return useMutation({
    mutationFn: (input: { profileId: string; origin: string; permission: BrowserSitePermission; decision: 'allow' | 'block' | 'ask' }) =>
      write<BrowserSiteSettings>('PUT', '/api/browser/sites/permissions', input, 'Could not save the permission'),
    onSuccess: invalidate,
  });
}

export function useSetSiteDisplay() {
  const invalidate = useInvalidateBrowser();
  return useMutation({
    mutationFn: (input: { profileId: string; site: string; zoomPercent?: number | null; appearance?: BrowserAppearance | null }) =>
      write<BrowserSiteSettings>('PUT', '/api/browser/sites/display', input, 'Could not save the site display'),
    onSuccess: invalidate,
  });
}

export function useForgetCertificate() {
  const invalidate = useInvalidateBrowser();
  return useMutation({
    mutationFn: (id: string) =>
      write<{ reloadedTabs: number }>('DELETE', `/api/browser/sites/certificates/${encodeURIComponent(id)}`, undefined, 'Could not forget the certificate'),
    onSuccess: invalidate,
  });
}
