/**
 * Settings → Browser → Site settings (PAN-6044, PRD §5.15, approved design `profiles.site-settings`):
 * per profile, each site's permission decisions, its zoom and appearance, and the certificates
 * the operator trusted.
 */
import { useState } from 'react';
import { toast } from 'sonner';
import {
  BROWSER_SITE_PERMISSIONS,
  DEFAULT_BROWSER_PROFILE_ID,
  type BrowserSitePermission,
  type BrowserSitePermissionRow,
} from '@overdeck/contracts';
import {
  useBrowserProfiles,
  useBrowserSites,
  useForgetCertificate,
  useSetSiteDisplay,
  useSetSitePermission,
} from './browserSettingsApi';

const PERMISSION_LABELS: Readonly<Record<BrowserSitePermission, string>> = {
  camera: 'Camera',
  microphone: 'Microphone',
  geolocation: 'Location',
  notifications: 'Notifications',
  'clipboard-read': 'Clipboard',
};

const TH = 'py-1.5 pr-3 font-medium';
const TD = 'py-1.5 pr-3';
const BUTTON = 'rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50';
const SELECT = 'rounded border border-border bg-background px-1 py-0.5 text-xs text-foreground';

const hostOf = (origin: string) => URL.parse(origin)?.host ?? origin;

function PermissionsTable({ profileId, rows }: { profileId: string; rows: readonly BrowserSitePermissionRow[] }) {
  const setPermission = useSetSitePermission();
  const origins = [...new Set(rows.map((row) => row.origin))].sort();
  const decisionOf = (origin: string, permission: BrowserSitePermission) =>
    rows.find((row) => row.origin === origin && row.permission === permission)?.decision ?? 'ask';
  if (origins.length === 0) return <p className="text-xs text-muted-foreground">No site has asked for a permission yet.</p>;
  return (
    <table className="w-full text-xs" data-testid="browser-site-permissions">
      <thead>
        <tr className="text-left text-muted-foreground border-b border-border">
          <th className={TH}>Site</th>
          {BROWSER_SITE_PERMISSIONS.map((permission) => (
            <th key={permission} className={TH}>
              {PERMISSION_LABELS[permission]}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {origins.map((origin) => (
          <tr key={origin} className="border-b border-border">
            <td className={`${TD} font-mono text-foreground`}>{hostOf(origin)}</td>
            {BROWSER_SITE_PERMISSIONS.map((permission) => (
              <td key={permission} data-label={PERMISSION_LABELS[permission]} className={TD}>
                <select
                  aria-label={`${PERMISSION_LABELS[permission]} for ${hostOf(origin)}`}
                  value={decisionOf(origin, permission)}
                  onChange={(event) =>
                    setPermission.mutate({
                      profileId,
                      origin,
                      permission,
                      decision: event.target.value as 'allow' | 'block' | 'ask',
                    })
                  }
                  className={SELECT}
                >
                  <option value="ask">Ask</option>
                  <option value="allow">Allow</option>
                  <option value="block">Block</option>
                </select>
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function SiteSettingsPanel() {
  const [profileId, setProfileId] = useState<string>(DEFAULT_BROWSER_PROFILE_ID);
  const { data: profiles } = useBrowserProfiles();
  const { data, error } = useBrowserSites(profileId);
  const setDisplay = useSetSiteDisplay();
  const forget = useForgetCertificate();
  const profileName = profiles?.profiles.find((profile) => profile.id === profileId)?.name ?? profileId;

  const forgetCertificate = (id: string, origin: string) =>
    forget.mutate(id, {
      onSuccess: ({ reloadedTabs }) =>
        toast.success(`Forgot the certificate for ${hostOf(origin)}; ${reloadedTabs} open tab${reloadedTabs === 1 ? '' : 's'} reloaded.`),
    });

  return (
    <div className="space-y-4">
      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        Showing settings for
        <select aria-label="Showing settings for" value={profileId} onChange={(event) => setProfileId(event.target.value)} className={SELECT}>
          {(profiles?.profiles ?? [{ id: DEFAULT_BROWSER_PROFILE_ID, name: 'Default' }]).map((profile) => (
            <option key={profile.id} value={profile.id}>
              {profile.name}
            </option>
          ))}
        </select>
      </label>
      {error && <p className="text-xs text-destructive">{error.message}</p>}
      {data && (
        <>
          <div>
            <h4 className="text-xs font-semibold text-foreground mb-1.5">Permissions</h4>
            <PermissionsTable profileId={profileId} rows={data.permissions} />
          </div>
          <div>
            <h4 className="text-xs font-semibold text-foreground mb-1.5">Zoom and appearance</h4>
            {data.display.length === 0 ? (
              <p className="text-xs text-muted-foreground">No site has its own zoom or appearance.</p>
            ) : (
              <table className="w-full text-xs" data-testid="browser-site-display">
                <thead>
                  <tr className="text-left text-muted-foreground border-b border-border">
                    <th className={TH}>Site</th>
                    <th className={TH}>Zoom</th>
                    <th className={TH}>Appearance</th>
                    <th className={TH}>
                      <span className="sr-only">Reset</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.display.map((row) => (
                    <tr key={row.site} className="border-b border-border">
                      <td className={`${TD} font-mono text-foreground`}>{row.site}</td>
                      <td data-label="Zoom" className={`${TD} font-mono tabular-nums text-foreground`}>{row.zoomPercent === null ? 'Default' : `${row.zoomPercent}%`}</td>
                      <td data-label="Appearance" className={`${TD} text-muted-foreground`}>{row.appearance === null ? 'Default' : row.appearance}</td>
                      <td className={TD}>
                        <button
                          type="button"
                          className={BUTTON}
                          onClick={() => setDisplay.mutate({ profileId, site: row.site, zoomPercent: null, appearance: null })}
                        >
                          Reset
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <div>
            <h4 className="text-xs font-semibold text-foreground mb-1.5">Trusted certificates</h4>
            {data.certificates.length === 0 ? (
              <p className="text-xs text-muted-foreground">No certificate is trusted in this profile.</p>
            ) : (
              <table className="w-full text-xs" data-testid="browser-site-certificates">
                <thead>
                  <tr className="text-left text-muted-foreground border-b border-border">
                    <th className={TH}>Site</th>
                    <th className={TH}>Issuer</th>
                    <th className={TH}>Profile</th>
                    <th className={TH}>
                      <span className="sr-only">Forget</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.certificates.map((row) => (
                    <tr key={row.id} className="border-b border-border">
                      <td className={`${TD} font-mono text-foreground`}>{hostOf(row.origin)}</td>
                      <td data-label="Issuer" className={`${TD} text-muted-foreground`}>{row.issuer}</td>
                      <td data-label="Profile" className={`${TD} text-muted-foreground`}>{profileName}</td>
                      <td className={TD}>
                        <button type="button" className={BUTTON} disabled={forget.isPending} onClick={() => forgetCertificate(row.id, row.origin)}>
                          Forget
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
      {(setDisplay.error ?? forget.error) && <p className="text-xs text-destructive">{(setDisplay.error ?? forget.error)!.message}</p>}
    </div>
  );
}
