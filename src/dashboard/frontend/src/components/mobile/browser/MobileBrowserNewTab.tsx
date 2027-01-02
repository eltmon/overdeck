/**
 * MobileBrowserNewTab — the phone's new-tab sheet (PAN-6051 D-9, FR-2, WI-8): an address field
 * (a URL, or a search with the configured engine, as the desktop omnibox resolves it), the
 * profile picker (the default preselected, Incognito listed) and, for a conversation or issue,
 * that owner's dev servers; a floating new tab lists every dev server. Each dev-server row has
 * Open, which opens a streamed tab at the row's URL, and On this device (D-11, D-12), which loads
 * it natively on the phone. Opening a tab shows it full screen.
 */
import { resolveAddressInput, resolveSearchUrlTemplate, type BrowserTabOwner } from '@overdeck/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { useBrowserProfiles, useBrowserSettings } from '../../Settings/browser/browserSettingsApi';
import { machineLabelOf, usePhoneCapabilities } from '../phoneCapabilities';
import { runOpenOnDevice } from './openOnDevice';
import { MobileSheet } from './MobileSheet';
import { listPhoneDevServers, openBrowserTab } from './mobileBrowserApi';
import { parseUrl } from '../../../lib/parseUrl';

export interface MobileBrowserNewTabProps {
  /** Whose tab it opens; null (the all-owners list) opens a floating tab. */
  readonly owner: BrowserTabOwner | null;
  readonly onClose: () => void;
  readonly onOpened: (tabId: string) => void;
}

const FLOATING: BrowserTabOwner = { kind: 'floating' };

export function MobileBrowserNewTab({ owner, onClose, onOpened }: MobileBrowserNewTabProps) {
  const queryClient = useQueryClient();
  const capabilities = usePhoneCapabilities();
  const settings = useBrowserSettings();
  const profiles = useBrowserProfiles();
  const servers = useQuery({
    queryKey: ['mobile-browser-dev-servers', owner === null ? 'all' : owner.kind === 'conversation' ? `c:${owner.name}` : owner.kind === 'issue' ? `i:${owner.issueId}` : 'all'],
    queryFn: () => listPhoneDevServers(owner),
    retry: false,
  });
  const [address, setAddress] = useState('');
  const [profileId, setProfileId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const defaultProfileId = profiles.data?.defaultProfileId ?? null;
  const chosenProfile = profileId ?? defaultProfileId;

  const open = useMutation({
    mutationFn: (url: string) =>
      openBrowserTab({
        owner: owner ?? FLOATING,
        url,
        ...(chosenProfile !== null && chosenProfile !== defaultProfileId ? { profileId: chosenProfile } : {}),
      }),
    onSuccess: (tab) => {
      void queryClient.invalidateQueries({ queryKey: ['mobile-browser-tabs'] });
      onOpened(tab.tabId);
    },
  });

  const go = () => {
    const text = address.trim();
    if (!text) return;
    const resolved = resolveAddressInput(text, settings.data ? resolveSearchUrlTemplate(settings.data) : undefined);
    if (resolved.kind === 'document') {
      setNotice('Open local files from the dashboard on the machine.');
      return;
    }
    setNotice(null);
    open.mutate(resolved.url);
  };

  return (
    <MobileSheet title="New tab" onClose={onClose}>
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          go();
        }}
      >
        <input
          aria-label="Address"
          autoFocus
          type="text"
          inputMode="url"
          enterKeyHint="go"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder="Search or type a URL"
          value={address}
          onChange={(event) => setAddress(event.target.value)}
          className="min-h-touch min-w-0 flex-1 rounded-md border border-border bg-muted px-3 font-mono-ui text-sm text-foreground outline-none"
        />
        <button type="submit" disabled={open.isPending} className="min-h-touch shrink-0 rounded-md border border-border px-4 text-sm font-medium text-foreground">
          Go
        </button>
      </form>
      {profiles.data && (
        <label className="flex min-h-touch items-center justify-between gap-3 text-sm text-foreground">
          Profile
          <select
            aria-label="Profile"
            value={chosenProfile ?? ''}
            onChange={(event) => setProfileId(event.target.value)}
            className="min-h-touch rounded-md border border-border bg-muted px-2 text-sm"
          >
            {profiles.data.profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name}
                {profile.id === defaultProfileId ? ' (default)' : ''}
              </option>
            ))}
          </select>
        </label>
      )}
      {(servers.data?.length ?? 0) > 0 && (
        <section aria-label="Dev servers" className="flex flex-col">
          <h3 className="pb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">Dev servers</h3>
          <ul className="divide-y divide-border">
            {servers.data!.map((server) => (
              <li key={`${server.machine?.environmentId ?? 'here'}:${server.port}:${server.url}`} className="flex min-h-touch items-center justify-between gap-2 py-1">
                <span className="min-w-0">
                  <span className="block break-words text-sm text-foreground">{server.label}</span>
                  <span className="block break-all font-mono-ui text-xs text-muted-foreground">
                    {parseUrl(server.url)?.host ?? server.url}
                    {server.machine ? ` · ${server.machine.label}` : ''}
                    {server.status === 'running' ? '' : ' · stopped'}
                  </span>
                </span>
                <button
                  type="button"
                  aria-label={`Open ${server.label} on this device`}
                  onClick={() => {
                    setNotice(null);
                    const executionHost = server.machine ? { kind: 'linked' as const, environmentId: server.machine.environmentId, label: server.machine.label } : undefined;
                    void runOpenOnDevice(
                      { url: server.url, ...(executionHost ? { executionHost } : {}) },
                      { capabilities, machineLabel: machineLabelOf(capabilities) },
                    ).then((text) => (text === null ? onClose() : setNotice(text)));
                  }}
                  className="min-h-touch shrink-0 rounded-md px-2 text-xs text-foreground"
                >
                  On this device
                </button>
                <button
                  type="button"
                  aria-label={`Open ${server.label}`}
                  disabled={open.isPending}
                  onClick={() => open.mutate(server.labelUrl ?? server.url)}
                  className="min-h-touch shrink-0 rounded-md border border-border px-3 text-sm font-medium text-foreground"
                >
                  Open
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {notice && <p className="text-xs text-muted-foreground">{notice}</p>}
      {open.isError && <p className="text-xs text-phone-danger">{open.error.message}</p>}
    </MobileSheet>
  );
}
