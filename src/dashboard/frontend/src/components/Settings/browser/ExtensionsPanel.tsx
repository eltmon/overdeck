/**
 * Settings → Browser → Extensions (PAN-6048 §6): the `Browser extensions` switch (a managed policy
 * can lock it), the `Profile` the rows show, `Add from Chrome Web Store…` and `Load unpacked…`, and
 * one row per installed extension: icon, name, version, source, an on/off switch for the selected
 * profile, `Reload` (`Reload from folder` for unpacked), `Remove`, `Review access` when an update
 * waits, and `Details`. Extensions never run in Incognito or the Agents profile, and the panel says so.
 */
import { useState } from 'react';
import type { BrowserExtensionView } from '@overdeck/contracts';
import { useConfirm } from '../../DialogProvider';
import { ExtensionImage } from '../../Stage/panes/browser/extensions/BrowserExtensionIcons';
import { Toggle } from '../Shared/Toggle';
import { ExtensionAddDialog, HeldUpdateDialog, useExtensionProfiles } from './ExtensionDialogs';
import {
  extensionIconUrl,
  useBrowserExtensions,
  useExtensionsSwitch,
  useReloadExtension,
  useRemoveExtension,
  useSetExtensionProfileState,
} from './extensionsApi';

const BUTTON = 'rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50';
const SELECT = 'rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground';

function sourceLabel(extension: BrowserExtensionView): string {
  return extension.source === 'webstore' ? 'Chrome Web Store' : `Unpacked: ${extension.sourcePath ?? ''}`;
}

function Details({ extension }: { readonly extension: BrowserExtensionView }) {
  return (
    <div className="mt-1 space-y-1 pl-9 text-xs text-muted-foreground">
      {extension.description && <p>{extension.description}</p>}
      <p>Permissions: {extension.permissions.length > 0 ? extension.permissions.join(', ') : 'none'}</p>
      <p>Host access: {extension.hostPermissions.length > 0 ? extension.hostPermissions.join(', ') : 'none'}</p>
      {extension.nativeHosts.map((host) => (
        <p key={host.name}>{host.found ? `Native app: ${host.name} found` : `Native app ${host.name} not found`}</p>
      ))}
      {extension.nativeHostsMessage && <p>{extension.nativeHostsMessage}</p>}
      {extension.unsupported.includes('identity') && (
        <p>{extension.name} uses Google sign-in (chrome.identity), which Overdeck&apos;s browser does not support.</p>
      )}
    </div>
  );
}

function ExtensionRow({
  extension,
  profileId,
  onReview,
}: {
  readonly extension: BrowserExtensionView;
  readonly profileId: string;
  readonly onReview: (extension: BrowserExtensionView) => void;
}) {
  const [details, setDetails] = useState(false);
  const setState = useSetExtensionProfileState();
  const reload = useReloadExtension();
  const remove = useRemoveExtension();
  const confirm = useConfirm();
  const on = extension.profiles.some((row) => row.profileId === profileId && row.enabled);
  const unpacked = extension.source === 'unpacked';
  const askRemove = async () => {
    const ok = await confirm({
      title: `Remove "${extension.name}"?`,
      message: `Remove "${extension.name}"? Its data in every profile is deleted.`,
      confirmLabel: 'Remove',
      variant: 'destructive',
    });
    if (ok) remove.mutate(extension.id);
  };
  const error = setState.error ?? reload.error ?? remove.error;
  return (
    <li className="py-3" data-testid="extension-row">
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3">
          <ExtensionImage src={extension.iconPath === null ? null : extensionIconUrl(extension.id)} name={extension.name} className="shrink-0 h-6 w-6" />
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">{extension.name}</span>
            <span className="ml-2 text-xs text-muted-foreground">{extension.version}</span>
            <p className="truncate text-xs text-muted-foreground">{sourceLabel(extension)}</p>
            {extension.heldUpdate && <p className="text-xs text-foreground">Update to {extension.heldUpdate.version} needs new access</p>}
          </div>
        </div>
        <span className="flex shrink-0 items-center gap-1.5">
          {extension.heldUpdate && (
            <button type="button" className={BUTTON} onClick={() => onReview(extension)}>
              Review access
            </button>
          )}
          <button type="button" className={BUTTON} disabled={reload.isPending} onClick={() => reload.mutate({ extensionId: extension.id, fromFolder: unpacked })}>
            {unpacked ? 'Reload from folder' : 'Reload'}
          </button>
          <button type="button" className={BUTTON} disabled={remove.isPending} onClick={() => void askRemove()}>
            Remove
          </button>
          <button type="button" className={BUTTON} aria-expanded={details} onClick={() => setDetails(!details)}>
            Details
          </button>
          <Toggle
            checked={setState.isPending && setState.variables?.enabled !== undefined ? setState.variables.enabled : on}
            ariaLabel={`${extension.name} in this profile`}
            onChange={(enabled) => setState.mutate({ extensionId: extension.id, profileId, enabled })}
          />
        </span>
      </div>
      {error && <p className="text-xs text-destructive mt-1">{error.message}</p>}
      {details && <Details extension={extension} />}
    </li>
  );
}

export function ExtensionsPanel() {
  const list = useBrowserExtensions();
  const toggle = useExtensionsSwitch();
  const profiles = useExtensionProfiles();
  const [profileId, setProfileId] = useState('default');
  const [adding, setAdding] = useState<'webstore' | 'folder' | null>(null);
  const [reviewing, setReviewing] = useState<BrowserExtensionView | null>(null);
  const status = list.data?.status;
  const enabled = toggle.isPending && toggle.variables !== undefined ? toggle.variables : (status?.enabled ?? true);
  const locked = status?.policy.locked === true;
  return (
    <div>
      <div className="flex items-center justify-between gap-4 py-3">
        <div className="min-w-0">
          <span className="text-sm font-medium text-foreground">Browser extensions</span>
          <p className="text-xs text-muted-foreground mt-0.5">
            {locked && status?.policy.message ? status.policy.message : "Manifest V3 extensions. They don't run in Incognito or the Agents profile."}
          </p>
          {toggle.error && <p className="text-xs text-destructive mt-0.5">{toggle.error.message}</p>}
        </div>
        <Toggle checked={enabled} disabled={status === undefined} locked={locked} ariaLabel="Browser extensions" onChange={(value) => toggle.mutate(value)} />
      </div>
      <div className="flex items-center justify-between gap-4 py-2">
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          Profile
          <select className={SELECT} value={profileId} onChange={(event) => setProfileId(event.target.value)} aria-label="Profile">
            {profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name}
              </option>
            ))}
          </select>
        </label>
        <span className="flex gap-1.5">
          <button type="button" className={BUTTON} onClick={() => setAdding('webstore')}>
            Add from Chrome Web Store…
          </button>
          <button type="button" className={BUTTON} onClick={() => setAdding('folder')}>
            Load unpacked…
          </button>
        </span>
      </div>
      {list.error && <p className="text-xs text-destructive">{list.error.message}</p>}
      {list.data && list.data.extensions.length === 0 && <p className="py-2 text-xs text-muted-foreground">No extensions installed.</p>}
      <ul className="divide-y divide-border">
        {(list.data?.extensions ?? []).map((extension) => (
          <ExtensionRow key={extension.id} extension={extension} profileId={profileId} onReview={setReviewing} />
        ))}
      </ul>
      <ExtensionAddDialog mode={adding} profileId={profileId} onClose={() => setAdding(null)} />
      <HeldUpdateDialog
        extension={
          reviewing?.heldUpdate
            ? { id: reviewing.id, name: reviewing.name, version: reviewing.heldUpdate.version, newWarnings: reviewing.heldUpdate.newWarnings }
            : null
        }
        onClose={() => setReviewing(null)}
      />
    </div>
  );
}
