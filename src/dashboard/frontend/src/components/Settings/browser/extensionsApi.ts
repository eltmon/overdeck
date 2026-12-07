/**
 * Browser extensions data (PAN-6048, PRD §5.14, §6): TanStack Query hooks over the admin routes
 * `/api/browser/extensions/*`. Every write refreshes the list. Settings → Browser → Extensions and
 * the browser pane's install prompt use them.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  BrowserExtensionInstallPreview,
  BrowserExtensionList,
  BrowserExtensionsStatus,
  BrowserExtensionView,
} from '@overdeck/contracts';
import { read, write } from './browserSettingsApi';

export const BROWSER_EXTENSIONS_KEY = ['browser', 'extensions'] as const;

const extensionPath = (extensionId: string, verb?: string) =>
  `/api/browser/extensions/${encodeURIComponent(extensionId)}${verb ? `/${verb}` : ''}`;

/** Profiles extensions never run in (D-5): they are not offered as targets. */
export const EXTENSION_INELIGIBLE_PROFILES: ReadonlySet<string> = new Set(['incognito', 'agents']);

export function useBrowserExtensions() {
  return useQuery({
    queryKey: BROWSER_EXTENSIONS_KEY,
    queryFn: () => read<BrowserExtensionList>('/api/browser/extensions', 'Could not load browser extensions'),
  });
}

/** Every write refreshes the list on success. */
function useExtensionWrite<I, O>(run: (input: I) => Promise<O>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: BROWSER_EXTENSIONS_KEY }),
  });
}

export const useExtensionsSwitch = () =>
  useExtensionWrite((enabled: boolean) =>
    write<BrowserExtensionsStatus>('PUT', '/api/browser/extensions/settings', { enabled }, 'Could not change browser extensions'),
  );

export const usePreviewExtension = () =>
  useMutation({
    mutationFn: (input: { readonly webstore: string } | { readonly folder: string }) =>
      write<BrowserExtensionInstallPreview>('POST', '/api/browser/extensions/preview', input, 'Could not read the extension'),
  });

export const useInstallExtension = () =>
  useExtensionWrite((input: { readonly previewId: string; readonly profileId: string }) =>
    write<BrowserExtensionView>('POST', '/api/browser/extensions', input, 'Could not add the extension'),
  );

export const useRemoveExtension = () =>
  useExtensionWrite((extensionId: string) => write<void>('DELETE', extensionPath(extensionId), undefined, 'Could not remove the extension'));

export const useReloadExtension = () =>
  useExtensionWrite((input: { readonly extensionId: string; readonly fromFolder: boolean }) =>
    write<BrowserExtensionView>('POST', extensionPath(input.extensionId, 'reload'), { fromFolder: input.fromFolder }, 'Could not reload the extension'),
  );

export const useSetExtensionProfileState = () =>
  useExtensionWrite((input: { readonly extensionId: string; readonly profileId: string; readonly enabled?: boolean; readonly pinned?: boolean }) =>
    write<BrowserExtensionView>(
      'PUT',
      `${extensionPath(input.extensionId, 'profiles')}/${encodeURIComponent(input.profileId)}`,
      { ...(input.enabled !== undefined ? { enabled: input.enabled } : {}), ...(input.pinned !== undefined ? { pinned: input.pinned } : {}) },
      'Could not change the extension',
    ),
  );

export const useApplyHeldUpdate = () =>
  useExtensionWrite((extensionId: string) => write<BrowserExtensionView>('POST', extensionPath(extensionId, 'update'), {}, 'Could not update the extension'));

/** The icon route of an installed extension. */
export const extensionIconUrl = (extensionId: string) => extensionPath(extensionId, 'icon');
