// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/renderer/src/components/settings/browser/passwords/BrowserPasswordsSection.tsx @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
// upstream: src/renderer/src/components/settings/browser/passwords/BrowserPasswordList.tsx @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
// upstream: src/renderer/src/components/settings/browser/passwords/BrowserPasswordPreferences.tsx @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046: structure only: Overdeck Settings rows and table.
/**
 * Settings → Browser → Passwords & passkeys (PAN-6046 PRD WI-19, §5.12, D-17a, SPEC
 * `settings.passwords`). The two toggles, the profile select, a searchable table of saved logins
 * (site, username, hidden password, last used, Reveal / Copy / Delete), Delete all, the re-auth line
 * and the Passkeys line for the server's OS. When passwords cannot be used on the server the panel
 * shows why and nothing else.
 *
 * Reveal and Copy fetch the password through the reveal route, which needs a system-password
 * re-auth within the last 5 minutes (D-9): a `reauth_required` answer opens the system-password
 * dialog and retries. A revealed password hides again after 30 s or when the panel unmounts.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import {
  browserPasskeyPlatformLine,
  browserPasswordReauthUnavailableCopy,
  DEFAULT_BROWSER_PROFILE_ID,
  INCOGNITO_BROWSER_PROFILE_ID,
  type BrowserPasswordEntrySummary,
  type BrowserPasswordsPlatform,
} from '@overdeck/contracts'

import {
  BrowserPasswordsRouteError,
  useBrowserPasswordEntries,
  useBrowserPasswordsStatus,
  useDeleteAllPasswords,
  useDeletePassword,
  useRevealPassword,
} from '../../../lib/browserPasswordsApi'
import { useConfirm } from '../../DialogProvider'
import { SystemPasswordDialog } from '../../Stage/panes/browser/passwords/SystemPasswordDialog'
import { Toggle } from '../Shared/Toggle'
import { PasswordEntryDialog } from './PasswordEntryDialog'
import { PasswordImportMenu } from './PasswordImportMenu'
import { PasswordNeverList } from './PasswordNeverList'
import { useBrowserProfiles, useBrowserSettings, useWriteBrowserSettings } from './browserSettingsApi'

const BUTTON = 'rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50'
const GHOST = 'rounded-md px-1.5 py-0.5 text-xs text-foreground hover:bg-muted disabled:opacity-50'
const TH = 'py-1.5 pr-3 font-medium text-left'
const TD = 'py-1.5 pr-3 align-middle'
const SELECT = 'rounded border border-border bg-background px-1 py-0.5 text-xs text-foreground'
const MASK = '••••••••'
/** How long a revealed password stays on screen. */
export const REVEAL_MS = 30_000

/** SPEC settings.passwords: the Passkeys line for the server's OS. */
export function settingsPasskeyLine(platform: BrowserPasswordsPlatform): string {
  switch (platform) {
    case 'linux':
      return 'USB security keys work. Platform passkeys open in your system browser.'
    case 'darwin':
      return 'Touch ID passkeys open in your system browser unless you use the desktop app.'
    case 'win32':
      return 'Windows Hello works through Chromium.'
    default:
      return browserPasskeyPlatformLine('other')
  }
}

const lastUsed = (entry: BrowserPasswordEntrySummary) =>
  entry.lastUsedAt === null ? 'Never' : new Date(entry.lastUsedAt).toLocaleDateString()

const siteOf = (origin: string) => URL.parse(origin)?.host ?? origin

/** A copy of `record` without `key` (a computed-key rest pattern would make the React Compiler skip the panel). */
function withoutKey(record: Readonly<Record<string, string>>, key: string): Readonly<Record<string, string>> {
  const copy = { ...record }
  delete copy[key]
  return copy
}

function SettingRow({ title, help, children }: { readonly title: string; readonly help: string; readonly children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-3">
      <div className="min-w-0">
        <span className="text-sm font-medium text-foreground">{title}</span>
        <p className="text-xs text-muted-foreground mt-0.5">{help}</p>
      </div>
      {children}
    </div>
  )
}

function Toggles({ machine, reauthAvailable }: { readonly machine: string; readonly reauthAvailable: boolean }) {
  const settings = useBrowserSettings()
  const write = useWriteBrowserSettings()
  const pending = write.isPending ? write.variables : undefined
  const offer = pending?.offerToSavePasswords ?? settings.data?.offerToSavePasswords ?? true
  const fillReauth = pending?.passwordFillReauth ?? settings.data?.passwordFillReauth ?? false
  return (
    <>
      <SettingRow title="Offer to save passwords" help="Saved logins stay on this machine, per profile.">
        <Toggle
          checked={offer}
          disabled={settings.data === undefined}
          ariaLabel="Offer to save passwords"
          onChange={(value) => write.mutate({ offerToSavePasswords: value })}
        />
      </SettingRow>
      <SettingRow
        title="Ask for your system password before filling"
        help={
          reauthAvailable
            ? `Without it, any program running as you on ${machine} that can reach Overdeck could fill a saved password into a page.`
            : browserPasswordReauthUnavailableCopy({ machine })
        }
      >
        <Toggle
          checked={fillReauth && reauthAvailable}
          disabled={settings.data === undefined || !reauthAvailable}
          ariaLabel="Ask for your system password before filling"
          onChange={(value) => write.mutate({ passwordFillReauth: value })}
        />
      </SettingRow>
      {write.error && <p className="text-xs text-destructive">{write.error.message}</p>}
    </>
  )
}

type PendingAction = { readonly entryId: string; readonly kind: 'reveal' | 'copy' }

export function PasswordsPanel() {
  const status = useBrowserPasswordsStatus()
  const profiles = useBrowserProfiles()
  const [profileId, setProfileId] = useState(DEFAULT_BROWSER_PROFILE_ID)
  const [search, setSearch] = useState('')
  const [revealed, setRevealed] = useState<Readonly<Record<string, string>>>({})
  const [reauthFor, setReauthFor] = useState<PendingAction | null>(null)
  // PAN-6046 WI-20: the Add (null entry) or Edit dialog.
  const [editing, setEditing] = useState<{ readonly entry: BrowserPasswordEntrySummary | null } | null>(null)
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>())
  const available = status.data?.availability?.available === true
  const entries = useBrowserPasswordEntries(profileId, available)
  const reveal = useRevealPassword(profileId)
  const remove = useDeletePassword(profileId)
  const removeAll = useDeleteAllPasswords(profileId)
  const confirm = useConfirm()

  // Revealed passwords never outlive the panel.
  useEffect(() => {
    const pending = timers.current
    return () => {
      for (const timer of pending) clearTimeout(timer)
      pending.clear()
    }
  }, [])

  if (status.error) return <p className="py-3 text-xs text-destructive">{status.error.message}</p>
  // A missing or malformed answer (an older server) reads as still checking, never a crash.
  if (!status.data?.availability) return <p className="py-3 text-xs text-muted-foreground">Checking saved passwords…</p>
  const { availability, reauthMethod, machine, platform } = status.data
  if (!availability.available) {
    return (
      <p className="py-3 text-sm text-foreground" role="status">
        {availability.message}
      </p>
    )
  }

  const profileOptions = (profiles.data?.profiles ?? [{ id: DEFAULT_BROWSER_PROFILE_ID, name: 'Default' }]).filter(
    (profile) => profile.id !== INCOGNITO_BROWSER_PROFILE_ID,
  )
  const profileName = profileOptions.find((profile) => profile.id === profileId)?.name ?? profileId
  const all = entries.data?.entries ?? []
  const needle = search.trim().toLowerCase()
  const shown = needle ? all.filter((entry) => entry.origin.toLowerCase().includes(needle) || entry.username.toLowerCase().includes(needle)) : all

  const hideLater = (entryId: string) => {
    const timer = setTimeout(() => {
      timers.current.delete(timer)
      setRevealed((current) => withoutKey(current, entryId))
    }, REVEAL_MS)
    timers.current.add(timer)
  }

  const run = (action: PendingAction) =>
    reveal.mutate(action.entryId, {
      onSuccess: ({ password }) => {
        if (action.kind === 'reveal') {
          setRevealed((current) => ({ ...current, [action.entryId]: password }))
          hideLater(action.entryId)
          return
        }
        void navigator.clipboard.writeText(password).then(
          () => toast.success('Password copied'),
          () => toast.error('Overdeck could not copy the password.'),
        )
      },
      onError: (error) => {
        if (error instanceof BrowserPasswordsRouteError && error.code === 'reauth_required') setReauthFor(action)
        else toast.error(error.message)
      },
    })

  const askDelete = async (entry: BrowserPasswordEntrySummary) => {
    const ok = await confirm({
      title: 'Delete saved password?',
      message: `Delete the saved password for ${siteOf(entry.origin)}${entry.username ? ` (${entry.username})` : ''}?`,
      confirmLabel: 'Delete',
      variant: 'destructive',
    })
    if (ok) remove.mutate(entry.id)
  }

  const askDeleteAll = async () => {
    const ok = await confirm({
      title: 'Delete all saved passwords?',
      message: `Delete all ${all.length} saved passwords in the ${profileName} profile? This cannot be undone.`,
      confirmLabel: 'Delete all',
      variant: 'destructive',
    })
    if (ok) removeAll.mutate(undefined, { onSuccess: ({ deleted }) => toast.success(`Deleted ${deleted} saved passwords`) })
  }

  return (
    <div className="space-y-2">
      <Toggles machine={machine} reauthAvailable={reauthMethod === 'system-password'} />
      <div className="flex flex-wrap items-center gap-3 pt-2">
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          Profile
          <select aria-label="Profile" value={profileId} onChange={(event) => setProfileId(event.target.value)} className={SELECT}>
            {profileOptions.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name}
              </option>
            ))}
          </select>
        </label>
        <input
          type="search"
          aria-label="Search saved passwords"
          placeholder="Search sites and usernames"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs text-foreground"
        />
        <button type="button" className={BUTTON} onClick={() => setEditing({ entry: null })}>
          Add
        </button>
        <button type="button" className={BUTTON} disabled={all.length === 0 || removeAll.isPending} onClick={() => void askDeleteAll()}>
          Delete all…
        </button>
      </div>
      {entries.error && <p className="text-xs text-destructive">{entries.error.message}</p>}
      {shown.length === 0 ? (
        <p className="py-2 text-xs text-muted-foreground">{all.length === 0 ? `No saved passwords in the ${profileName} profile.` : 'No saved passwords match.'}</p>
      ) : (
        <table className="w-full text-xs" aria-label="Saved logins">
          <thead>
            <tr className="text-muted-foreground">
              <th className={TH}>Site</th>
              <th className={TH}>Username</th>
              <th className={TH}>Password</th>
              <th className={TH}>Last used</th>
              <th className={TH}>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((entry) => (
              <tr key={entry.id} className="border-t border-border">
                <td className={`${TD} font-mono-ui text-foreground`}>{siteOf(entry.origin)}</td>
                <td className={`${TD} text-foreground`}>{entry.username}</td>
                <td className={`${TD} font-mono-ui text-foreground`} aria-label={revealed[entry.id] === undefined ? 'Password hidden' : 'Password'}>
                  {revealed[entry.id] ?? MASK}
                </td>
                <td data-label="Last used" className={`${TD} text-muted-foreground`}>{lastUsed(entry)}</td>
                <td className={TD}>
                  <span className="flex justify-end gap-1">
                    <button
                      type="button"
                      className={GHOST}
                      title="Asks for your system password"
                      disabled={reauthMethod === 'unavailable'}
                      onClick={() =>
                        revealed[entry.id] === undefined
                          ? run({ entryId: entry.id, kind: 'reveal' })
                          : setRevealed((current) => withoutKey(current, entry.id))
                      }
                    >
                      {revealed[entry.id] === undefined ? 'Reveal' : 'Hide'}
                    </button>
                    <button type="button" className={GHOST} disabled={reauthMethod === 'unavailable'} onClick={() => run({ entryId: entry.id, kind: 'copy' })}>
                      Copy
                    </button>
                    <button type="button" className={GHOST} onClick={() => setEditing({ entry })}>
                      Edit
                    </button>
                    <button type="button" className={GHOST} onClick={() => void askDelete(entry)}>
                      Delete
                    </button>
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <PasswordImportMenu profileId={profileId} />
      <PasswordNeverList profileId={profileId} origins={entries.data?.neverOrigins ?? []} />
      <p className="text-xs text-muted-foreground">
        {reauthMethod === 'system-password' ? 'Reveal and Copy ask for your system password.' : browserPasswordReauthUnavailableCopy({ machine })}
      </p>
      <SettingRow title="Passkeys" help={settingsPasskeyLine(platform)}>
        {null}
      </SettingRow>
      {editing ? (
        <PasswordEntryDialog
          key={editing.entry?.id ?? 'new'}
          profileId={profileId}
          {...(editing.entry ? { entry: editing.entry } : {})}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {reauthFor ? (
        <SystemPasswordDialog
          purpose="reveal"
          onVerified={() => {
            const action = reauthFor
            setReauthFor(null)
            run(action)
          }}
          onCancel={() => setReauthFor(null)}
        />
      ) : null}
    </div>
  )
}
