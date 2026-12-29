/**
 * Settings → Browser → Profiles (PAN-6044, PRD §5.15, approved design `profiles.settings`): every
 * browser profile with its kind, cookies and where it is used; rename, delete and add; the
 * default profile and the rule for new tabs.
 */
import { useState } from 'react';
import { AGENT_BROWSER_PROFILE_ID, type BrowserProfileBindingScope, type BrowserProfileScope, type BrowserProfileView } from '@overdeck/contracts';
import { useConfirm } from '../../DialogProvider';
import { ClearCookiesDialog } from './ClearCookiesDialog';
import { NewProfileDialog } from './NewProfileDialog';
import { Segmented } from './Segmented';
import {
  useBrowserProfiles,
  useDeleteBrowserProfile,
  useRenameBrowserProfile,
  useWriteBrowserSettings,
} from './browserSettingsApi';

const KIND_LABELS: Readonly<Record<BrowserProfileView['kind'], string>> = {
  persistent: 'Persistent',
  ephemeral: 'Ephemeral',
  imported: 'Imported',
  managed: 'Managed',
};

const SCOPE_OPTIONS: ReadonlyArray<{ value: BrowserProfileScope; label: string }> = [
  { value: 'shared', label: 'Shared Default' },
  { value: 'project', label: 'One per project' },
  { value: 'workspace', label: 'One per workspace' },
];

const ROW = 'flex items-center justify-between gap-4 py-3';
const BUTTON = 'rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed';

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function scopeText(scope: BrowserProfileBindingScope): string {
  if (scope.kind === 'project') return `project ${scope.projectKey}`;
  if (scope.kind === 'issue') return `workspace feature-${scope.issueId.toLowerCase()}`;
  return `conversation ${scope.name}`;
}

/** The Source column text of the approved design. */
export function profileSourceText(profile: BrowserProfileView): string {
  if (profile.builtIn) {
    if (profile.kind === 'ephemeral') return 'Built in · cleared when the last tab closes'
    // PAN-6042 D-9: the cookie jar of tabs agents open.
    return profile.id === AGENT_BROWSER_PROFILE_ID ? 'Built in · used by tabs agents open' : 'Built in'
  }
  if (profile.kind === 'imported' && profile.source) {
    return `Imported from ${capitalize(profile.source.browserFamily)} · ${profile.source.profileName}`;
  }
  if (profile.kind === 'managed' && profile.owner) {
    return profile.owner.kind === 'project' ? `Managed for project ${profile.owner.projectKey}` : `Managed for ${scopeText(profile.owner)}`;
  }
  if (profile.bindings.length > 0) return `Used for new tabs in ${profile.bindings.map(scopeText).join(', ')}`;
  return '';
}

function RenameCell({ profile, onDone }: { profile: BrowserProfileView; onDone: () => void }) {
  const [name, setName] = useState(profile.name);
  const rename = useRenameBrowserProfile();
  const save = () => {
    if (name.trim() === '' || name.trim() === profile.name) return onDone();
    rename.mutate({ profileId: profile.id, name: name.trim() }, { onSuccess: onDone });
  };
  return (
    <div>
      <input
        aria-label={`New name for ${profile.name}`}
        autoFocus
        value={name}
        maxLength={48}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') save();
          if (event.key === 'Escape') onDone();
        }}
        onBlur={save}
        className="w-full rounded border border-border bg-background px-1.5 py-0.5 text-xs text-foreground"
      />
      {rename.error && <p className="text-xs text-destructive mt-1">{rename.error.message}</p>}
    </div>
  );
}

export function ProfilesPanel() {
  const { data, error } = useBrowserProfiles();
  const writeSettings = useWriteBrowserSettings();
  const deleteProfile = useDeleteBrowserProfile();
  const confirm = useConfirm();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [clearing, setClearing] = useState<BrowserProfileView | null>(null);

  if (error) return <p className="text-xs text-destructive">{error.message}</p>;
  if (!data) return <p className="text-xs text-muted-foreground">Loading profiles…</p>;

  const remove = async (profile: BrowserProfileView) => {
    const tabs = `${profile.openTabs} open tab${profile.openTabs === 1 ? '' : 's'}`;
    const ok = await confirm({
      title: `Delete ${profile.name}?`,
      message: `Delete ${profile.name}? Its ${tabs} close and its cookies, history and site settings are deleted.`,
      confirmLabel: 'Delete',
      variant: 'destructive',
    });
    if (ok) deleteProfile.mutate(profile.id);
  };

  return (
    <div>
      <table className="w-full text-xs" data-testid="browser-profiles-table">
        <thead>
          <tr className="text-left text-muted-foreground border-b border-border">
            <th className="py-1.5 pr-3 font-medium">Name</th>
            <th className="py-1.5 pr-3 font-medium">Kind</th>
            <th className="py-1.5 pr-3 font-medium text-right">Cookies</th>
            <th className="py-1.5 pr-3 font-medium">Source</th>
            <th className="py-1.5 font-medium">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {data.profiles.map((profile) => {
            const readOnly = profile.builtIn || profile.kind === 'managed';
            return (
              <tr key={profile.id} data-testid={`browser-profile-row-${profile.id}`} className="border-b border-border">
                <td className="py-1.5 pr-3 text-foreground">
                  {renaming === profile.id ? (
                    <RenameCell profile={profile} onDone={() => setRenaming(null)} />
                  ) : (
                    <span className="flex items-center gap-2">
                      {profile.name}
                      {profile.id === data.defaultProfileId && (
                        <span className="rounded-sm border border-border px-1 text-[10px] uppercase tracking-wide text-muted-foreground">
                          default
                        </span>
                      )}
                    </span>
                  )}
                </td>
                <td className="py-1.5 pr-3 text-muted-foreground">{KIND_LABELS[profile.kind]}</td>
                <td data-label="Cookies" className="py-1.5 pr-3 text-right font-mono tabular-nums text-foreground">{profile.cookies ?? '—'}</td>
                <td data-label="Source" className="py-1.5 pr-3 text-muted-foreground">{profileSourceText(profile)}</td>
                <td className="py-1.5">
                  <span className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      className={BUTTON}
                      disabled={readOnly}
                      title={readOnly ? 'Overdeck names this profile' : undefined}
                      onClick={() => setRenaming(profile.id)}
                    >
                      Rename
                    </button>
                    <button type="button" className={BUTTON} onClick={() => setClearing(profile)}>
                      Clear data
                    </button>
                    <button
                      type="button"
                      className={BUTTON}
                      disabled={profile.builtIn}
                      title={profile.builtIn ? 'Built-in profiles cannot be deleted' : undefined}
                      onClick={() => void remove(profile)}
                    >
                      Delete
                    </button>
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {deleteProfile.error && <p className="text-xs text-destructive mt-2">{deleteProfile.error.message}</p>}
      <div className="mt-3">
        <button type="button" className={BUTTON} onClick={() => setAdding(true)}>
          Add profile
        </button>
      </div>

      <div className={`${ROW} mt-3 border-t border-border`}>
        <div className="min-w-0">
          <span className="text-sm font-medium text-foreground">Default profile</span>
          <p className="text-xs text-muted-foreground mt-0.5">New tabs use it unless the rule below says otherwise.</p>
        </div>
        <select
          aria-label="Default profile"
          value={data.defaultProfileId}
          onChange={(event) => writeSettings.mutate({ defaultProfileId: event.target.value })}
          className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
        >
          {data.profiles.map((profile) => (
            <option key={profile.id} value={profile.id}>
              {profile.name}
            </option>
          ))}
        </select>
      </div>
      <div className={ROW}>
        <div className="min-w-0">
          <span className="text-sm font-medium text-foreground">New tabs use</span>
          <p className="text-xs text-muted-foreground mt-0.5">
            Shared Default uses the default profile; the others give each project or workspace its own profile.
          </p>
        </div>
        <Segmented
          label="New tabs use"
          value={data.scope}
          options={SCOPE_OPTIONS}
          onChange={(scope) => writeSettings.mutate({ scope })}
          disabled={writeSettings.isPending}
        />
      </div>
      {writeSettings.error && <p className="text-xs text-destructive">{writeSettings.error.message}</p>}
      <p className="text-xs text-muted-foreground mt-2">Tabs on a linked machine keep a separate cookie jar for that machine.</p>

      <NewProfileDialog open={adding} onClose={() => setAdding(false)} />
      <ClearCookiesDialog profile={clearing} onClose={() => setClearing(null)} />
    </div>
  );
}
