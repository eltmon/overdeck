/**
 * Settings → Providers → Google: the Antigravity credential panel (PAN-6434 WI-12, D15, D20).
 *
 * Shows whether agy is signed in with Google and which method Antigravity launches use,
 * lets the operator choose the method (`models.providers.google.antigravity_auth`), and
 * opens a sign-in terminal running agy's own `agy login`. Sign out runs `agy logout`,
 * which is machine-wide, so it asks first. Agy keeps its sign-in; Overdeck never reads it.
 * Without agy it shows the install row of Home (PAN-8321).
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { Modal } from '../../shared/Modal';
import formStyles from '../../shared/ModalForm.module.css';
import { popoutTerminal } from '../../TerminalPanel';
import { SIMPLE_STRINGS } from '../../../lib/simple/strings';
import { GOOGLE_INSTALL_ROW } from '../../home/GetSetUpCard';
import { SetUpRow } from '../../home/SetUpRow';
import { useSetupInstalls } from '../../home/useSetupInstalls';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { settingsPlaceProps } from '../settingsPlace';

export type AntigravityAuthMode = 'auto' | 'google-sign-in' | 'api-key' | 'agent-platform';
type AntigravityAuthMethod = 'google-sign-in' | 'gemini-api-key' | 'agent-platform';

export interface AntigravityAuthStatus {
  installed: boolean;
  signedIn: boolean;
  setting: AntigravityAuthMode;
  method: AntigravityAuthMethod | null;
  ready: boolean;
  error: string | null;
  keyringUnavailable: { recordedAt: string; retryAt: string } | null;
  autoFallback: { reason: 'not-signed-in' | 'keyring-unavailable' } | null;
}

const BASE = '/api/settings/antigravity-auth';
const STATUS_KEY = ['antigravity-auth-status'] as const;
/** After Sign in, re-read the status this often until agy is signed in or the limit passes. */
export const SIGN_IN_POLL_MS = 3_000;
export const SIGN_IN_POLL_LIMIT_MS = 10 * 60_000;

const MODE_OPTIONS: ReadonlyArray<{ value: AntigravityAuthMode; label: string }> = [
  { value: 'auto', label: 'Automatic (Google sign-in, then Agent Platform)' },
  { value: 'google-sign-in', label: 'Google sign-in' },
  { value: 'api-key', label: 'Gemini API key' },
  { value: 'agent-platform', label: 'Agent Platform' },
];

const METHOD_LABEL: Record<AntigravityAuthMethod, string> = {
  'google-sign-in': 'Google sign-in',
  'gemini-api-key': 'Gemini API key',
  'agent-platform': 'Agent Platform',
};

async function antigravityRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const parsed = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(parsed.error || `Antigravity request failed (${response.status})`);
  return parsed;
}

function statusText(status: AntigravityAuthStatus): string {
  if (status.signedIn) return 'signed in with Google';
  return status.keyringUnavailable ? 'agy could not reach the system keyring' : 'not signed in';
}

/** Local `HH:MM`, matching the server's `antigravityKeyringUnavailableMessage` (PAN-6468 D9). */
const hhmm = (iso: string): string => new Date(iso).toTimeString().slice(0, 5);

const AUTO_FALLBACK_TEXT: Record<'not-signed-in' | 'keyring-unavailable', string> = {
  'not-signed-in': 'agy is not signed in with Google',
  'keyring-unavailable': 'agy could not reach the system keyring',
};

export function AntigravityAuthPanel({ googleEnabled }: { googleEnabled: boolean }) {
  const queryClient = useQueryClient();
  const [signInStartedAt, setSignInStartedAt] = useState<number | null>(null);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [busy, setBusy] = useState<'sign-in' | 'sign-out' | 'mode' | null>(null);
  const { data: status, error: loadError } = useQuery<AntigravityAuthStatus>({
    queryKey: STATUS_KEY,
    queryFn: () => antigravityRequest<AntigravityAuthStatus>('GET', ''),
    refetchInterval: (query) => (
      signInStartedAt !== null && !query.state.data?.signedIn && Date.now() - signInStartedAt < SIGN_IN_POLL_LIMIT_MS
        ? SIGN_IN_POLL_MS
        : false
    ),
  });

  // The install of agy has ended, here or in another tab: read the status again.
  const installed = useSetupInstalls().targets?.agy?.job.state === 'succeeded';
  useEffect(() => {
    if (installed) void queryClient.invalidateQueries({ queryKey: STATUS_KEY });
  }, [installed, queryClient]);

  const run = async (action: 'sign-in' | 'sign-out' | 'mode', work: () => Promise<void>) => {
    setBusy(action);
    // No `finally`: the React Compiler skips components that use one, and the catch takes every error.
    try {
      await work();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Antigravity request failed');
    }
    setBusy(null);
  };

  const changeMode = (mode: AntigravityAuthMode) => run('mode', async () => {
    queryClient.setQueryData(STATUS_KEY, await antigravityRequest<AntigravityAuthStatus>('PUT', '/mode', { mode }));
  });

  const signIn = () => run('sign-in', async () => {
    const { sessionName } = await antigravityRequest<{ sessionName: string }>('POST', '/sign-in', {});
    popoutTerminal(sessionName, 'Antigravity sign-in');
    setSignInStartedAt(Date.now());
  });

  const signOut = () => run('sign-out', async () => {
    queryClient.setQueryData(STATUS_KEY, await antigravityRequest<AntigravityAuthStatus>('POST', '/sign-out', {}));
    setSignInStartedAt(null);
    setConfirmSignOut(false);
  });

  return (
    <div className="space-y-2 border-t border-border pt-3" data-testid="antigravity-auth-panel">
      <div className="text-xs font-medium text-foreground">Antigravity</div>
      {!googleEnabled && (
        <p className="text-xs text-muted-foreground">
          Turn on the Google provider to use Antigravity models. No API key is needed with Google sign-in.
        </p>
      )}
      {!status && !loadError && <p className="text-xs text-muted-foreground">Checking agy…</p>}
      {loadError && <p className="text-xs text-warning-foreground">{loadError.message}</p>}
      {status && (
        <>
          {status.installed
            ? <p className="text-xs text-muted-foreground">Antigravity: {statusText(status)}</p>
            : <SetUpRow row={GOOGLE_INSTALL_ROW} strings={SIMPLE_STRINGS.setup} />}
          {status.keyringUnavailable && (
            <p className="text-xs text-warning-foreground">
              agy recorded a keyring timeout at {hhmm(status.keyringUnavailable.recordedAt)} and reads no Google sign-in
              until {hhmm(status.keyringUnavailable.retryAt)}. Unlock the keyring; agy tries it again after that time.
            </p>
          )}
          <p className={`text-xs ${status.autoFallback?.reason === 'keyring-unavailable' ? 'text-warning-foreground' : 'text-muted-foreground'}`}>
            Uses: {status.method ? METHOD_LABEL[status.method] : 'no credential'}
            {status.autoFallback && ` (automatic mode: ${AUTO_FALLBACK_TEXT[status.autoFallback.reason]})`}
          </p>
          {/* Explicit google-sign-in with an active marker: status.error is antigravityKeyringUnavailableMessage, already shown above. */}
          {status.installed && !status.ready && status.error && !status.keyringUnavailable && <p className="text-xs text-warning-foreground">{status.error}</p>}
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-foreground">{settingsPlaceLabel('provider-google-credential')}</span>
            <select
              {...settingsPlaceProps('provider-google-credential')}
              value={status.setting}
              disabled={busy !== null}
              onChange={(event) => void changeMode(event.target.value as AntigravityAuthMode)}
              className="w-full bg-background border border-border rounded-md px-3 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary focus:border-primary"
            >
              {MODE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </label>
          <div className="flex items-center gap-2">
            {status.installed && !status.signedIn && (
              <button
                type="button"
                onClick={() => void signIn()}
                disabled={busy !== null}
                className="text-xs text-primary hover:text-primary/80 font-medium disabled:opacity-50 flex items-center gap-1"
              >
                {busy === 'sign-in' && <Loader2 className="w-3 h-3 animate-spin" />}
                Sign in with Google (Antigravity)
              </button>
            )}
            {status.signedIn && (
              <button
                type="button"
                onClick={() => setConfirmSignOut(true)}
                disabled={busy !== null}
                className="text-xs text-muted-foreground hover:text-foreground font-medium disabled:opacity-50"
              >
                Sign out
              </button>
            )}
          </div>
        </>
      )}
      {confirmSignOut && (
        <Modal
          title="Sign out of agy?"
          size="narrow"
          onClose={() => setConfirmSignOut(false)}
          dismissible={busy !== 'sign-out'}
          footer={
            <>
              <button type="button" onClick={() => setConfirmSignOut(false)} disabled={busy === 'sign-out'} className={formStyles.button}>
                Cancel
              </button>
              <button type="button" onClick={() => void signOut()} disabled={busy === 'sign-out'} className={formStyles.destructiveButton}>
                {busy === 'sign-out' && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Sign out
              </button>
            </>
          }
        >
          <p className={`${formStyles.content} text-sm text-muted-foreground`}>
            Sign out of agy on this machine? This also signs out your own agy CLI, and Antigravity conversations that use
            Google sign-in stop working until you sign in again.
          </p>
        </Modal>
      )}
    </div>
  );
}
