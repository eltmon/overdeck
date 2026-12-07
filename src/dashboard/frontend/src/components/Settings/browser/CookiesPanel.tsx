/**
 * Settings → Browser → Session & cookies (PAN-6044, PRD §5.15): clearing the Default profile's
 * cookies, all or Google's only. PAN-6045 (P9) adds, above it, the import row (the last import and
 * "Import cookies…", which opens the cookie-import wizard, or the policy's refusal) and, below it,
 * "Keep sign-ins that end when the browser closes" (`browser.keep_session_cookies`) and the
 * disclosure note.
 */
import { useState } from 'react';
import { toast } from 'sonner';
import { DEFAULT_BROWSER_PROFILE_ID, type BrowserCookieImportRecord } from '@overdeck/contracts';
import { useCookieImportSources } from '../../../lib/cookieImportApi';
import { useCookieImportWizard } from '../../../lib/cookieImportWizardStore';
import { useConfirm } from '../../DialogProvider';
import { Toggle } from '../Shared/Toggle';
import { ClearCookiesDialog } from './ClearCookiesDialog';
import { useBrowserSettings, useClearBrowserCookies, useWriteBrowserSettings } from './browserSettingsApi';

const BUTTON = 'rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50';
const DEFAULT_PROFILE = { id: DEFAULT_BROWSER_PROFILE_ID, name: 'Default' };

export function lastImportLine(record: BrowserCookieImportRecord | null): string {
  if (record === null) return 'No cookies imported yet.';
  return `Imported ${record.imported.toLocaleString('en-US')} cookies from ${record.sourceLabel} into ${record.profileName} on ${record.importedAt.slice(0, 10)}.`;
}

function ImportRow() {
  const sources = useCookieImportSources();
  const policy = sources.data?.policy;
  const refused = policy !== undefined && !policy.allowed;
  const line = sources.error
    ? sources.error.message
    : refused
      ? (policy.message ?? 'Cookie import is off.')
      : sources.data
        ? lastImportLine(sources.data.lastImport ?? null)
        : 'Looking for the last import…';
  return (
    <div className="flex items-center justify-between gap-4 py-3">
      <div className="min-w-0">
        <span className="text-sm font-medium text-foreground">Import cookies</span>
        <p className="text-xs text-muted-foreground mt-0.5">{line}</p>
      </div>
      <button type="button" className={BUTTON} disabled={refused} onClick={() => useCookieImportWizard.getState().open()}>
        Import cookies…
      </button>
    </div>
  );
}

function KeepSessionRow() {
  const settings = useBrowserSettings();
  const write = useWriteBrowserSettings();
  const checked = write.isPending && write.variables?.keepSessionCookies !== undefined ? write.variables.keepSessionCookies : (settings.data?.keepSessionCookies ?? true);
  return (
    <div className="flex items-center justify-between gap-4 py-3">
      <div className="min-w-0">
        <span className="text-sm font-medium text-foreground">
          Keep sign-ins that end when the browser closes
        </span>
        <p className="text-xs text-muted-foreground mt-0.5">Keeps session cookies across engine restarts.</p>
        {write.error && <p className="text-xs text-destructive mt-0.5">{write.error.message}</p>}
      </div>
      <Toggle
        checked={checked}
        disabled={settings.data === undefined}
        ariaLabel="Keep sign-ins that end when the browser closes"
        onChange={(value) => write.mutate({ keepSessionCookies: value })}
      />
    </div>
  );
}

export function CookiesPanel() {
  const [clearing, setClearing] = useState(false);
  const clearGoogle = useClearBrowserCookies();
  const confirm = useConfirm();

  const askClearGoogle = async () => {
    const ok = await confirm({
      title: 'Clear Google cookies?',
      message: "Clear Google cookies in Default? Google and YouTube sign-ins on Google's own pages end.",
      confirmLabel: 'Clear Google cookies',
      variant: 'destructive',
    });
    if (!ok) return;
    clearGoogle.mutate(
      { profileId: DEFAULT_BROWSER_PROFILE_ID, scope: 'google' },
      {
        onSuccess: ({ removed }) => toast.success(`Cleared ${removed} Google cookie${removed === 1 ? '' : 's'} from Default`),
      },
    );
  };

  return (
    <div>
      <ImportRow />
      <div className="flex items-center justify-between gap-4 py-3">
        <div className="min-w-0">
          <span className="text-sm font-medium text-foreground">Clear cookies</span>
          <p className="text-xs text-muted-foreground mt-0.5">Signs the Default profile out of every site.</p>
        </div>
        <span className="flex shrink-0 gap-1.5">
          <button type="button" className={BUTTON} onClick={() => setClearing(true)}>
            Clear cookies…
          </button>
          <button type="button" className={BUTTON} disabled={clearGoogle.isPending} onClick={() => void askClearGoogle()}>
            Clear Google cookies…
          </button>
        </span>
      </div>
      {clearGoogle.error && <p className="text-xs text-destructive">{clearGoogle.error.message}</p>}
      <KeepSessionRow />
      <p className="py-2 text-xs text-muted-foreground">Cookies are copied once into the profile you choose. Google sign-ins are never imported.</p>
      <ClearCookiesDialog profile={clearing ? DEFAULT_PROFILE : null} onClose={() => setClearing(false)} />
    </div>
  );
}
