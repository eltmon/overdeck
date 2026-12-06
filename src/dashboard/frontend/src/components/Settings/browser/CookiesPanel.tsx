/**
 * Settings → Browser → Session & cookies (PAN-6044, PRD §5.15): clearing the Default profile's
 * cookies, all or Google's only. P9 adds the import and session-cookie rows to this panel.
 */
import { useState } from 'react';
import { toast } from 'sonner';
import { DEFAULT_BROWSER_PROFILE_ID } from '@overdeck/contracts';
import { useConfirm } from '../../DialogProvider';
import { ClearCookiesDialog } from './ClearCookiesDialog';
import { useClearBrowserCookies } from './browserSettingsApi';

const BUTTON = 'rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50';
const DEFAULT_PROFILE = { id: DEFAULT_BROWSER_PROFILE_ID, name: 'Default' };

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
      <ClearCookiesDialog profile={clearing ? DEFAULT_PROFILE : null} onClose={() => setClearing(false)} />
    </div>
  );
}
