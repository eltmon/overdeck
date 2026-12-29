/**
 * Settings → Security (PAN-4594): the `security.semgrep` controls, backed by the
 * path-scoped settings door (`GET`/`PUT /api/semgrep/settings`), plus the managed
 * install button (`POST /api/prereqs/install`). Self-contained, like
 * `MergeTrainBatchingSection`. `OutsideFoldersPanel` follows them.
 */
import { useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { SettingsRow } from '../primitives';
import { useSemgrepSettings } from '../hooks/useSemgrepSettings';
import { Modal } from '../../shared/Modal';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { settingsPlaceProps } from '../settingsPlace';
import { OutsideFoldersPanel } from './OutsideFoldersPanel';

const SEMGREP_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

function Switch({ checked, disabled, label, testId, onChange }: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  testId: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-testid={testId}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 disabled:opacity-50 ${
        checked ? 'bg-primary' : 'bg-muted'
      }`}
    >
      <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
        checked ? 'translate-x-[18px]' : 'translate-x-[3px]'
      }`} />
    </button>
  );
}

function ConfigsField({ value, disabled, onSave, onError }: {
  value: string[] | undefined;
  disabled: boolean;
  onSave: (next: string[]) => void;
  onError: (message: string | null) => void;
}) {
  const [lastValue, setLastValue] = useState(value);
  const [draft, setDraft] = useState((value ?? []).join('\n'));
  if (value !== lastValue) {
    setLastValue(value);
    setDraft((value ?? []).join('\n'));
  }
  const commit = () => {
    const next = draft.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    if (next.length === 0) {
      onError('Add at least one rule config');
      setDraft((value ?? []).join('\n'));
      return;
    }
    onError(null);
    if (JSON.stringify(next) !== JSON.stringify(value ?? [])) onSave(next);
    setDraft(next.join('\n'));
  };
  return (
    <textarea
      aria-label="Rule configs"
      data-testid="semgrep-configs-input"
      value={draft}
      disabled={disabled}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      rows={3}
      className="w-64 rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground disabled:opacity-50"
    />
  );
}

function TimeoutField({ value, disabled, onSave, onError }: {
  value: number | undefined;
  disabled: boolean;
  onSave: (next: number) => void;
  onError: (message: string | null) => void;
}) {
  const [lastValue, setLastValue] = useState(value);
  const [draft, setDraft] = useState(value === undefined ? '' : String(value));
  if (value !== lastValue) {
    setLastValue(value);
    setDraft(value === undefined ? '' : String(value));
  }
  const commit = () => {
    const next = Number(draft);
    if (!Number.isInteger(next) || next < 1) {
      onError('Timeout must be a whole number of seconds, 1 or more');
      setDraft(value === undefined ? '' : String(value));
      return;
    }
    onError(null);
    if (next !== value) onSave(next);
  };
  return (
    <input
      type="number"
      min={1}
      step={1}
      aria-label="Scan timeout (seconds)"
      data-testid="semgrep-timeout-input"
      value={draft}
      disabled={disabled}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => { if (event.key === 'Enter') commit(); }}
      className="w-20 rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground disabled:opacity-50"
    />
  );
}

function installStatusText(
  enabled: boolean,
  installed: boolean | undefined,
  installing: boolean,
  pinnedVersion: string,
  statusError: string | null,
): string {
  if (!enabled) return 'Turn Semgrep on to install it.';
  if (installing) return 'Installing… this can take several minutes';
  if (installed === true) return `Semgrep ${pinnedVersion} installed`;
  if (installed === false) return 'Not installed';
  if (statusError) return `Failed to check the install state: ${statusError}`;
  return 'Checking install state…';
}

export function SecuritySection() {
  const {
    settings, loadError, save, saveTierConsent, saving, serverError,
    installed, installStatusError, installStatusFetching, retryInstallStatus,
    install, installing, installMessage,
  } = useSemgrepSettings();
  const [clientError, setClientError] = useState<string | null>(null);
  const [consentOpen, setConsentOpen] = useState(false);
  const [consentToken, setConsentToken] = useState('');
  const [consentError, setConsentError] = useState<string | null>(null);
  const [confirmingConsent, setConfirmingConsent] = useState(false);
  const [tokenDraft, setTokenDraft] = useState('');
  const [tokenError, setTokenError] = useState<string | null>(null);

  const header = (
    <h2 className="text-foreground text-base font-semibold tracking-tight mb-4 flex items-center gap-2">
      <ShieldAlert className="w-4 h-4 text-muted-foreground" />
      {settingsPlaceLabel('security')}
    </h2>
  );

  if (loadError) {
    return (
      <section {...settingsPlaceProps('security')} className="py-6 scroll-mt-4">
        {header}
        <div
          data-testid="semgrep-settings-load-error"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive"
        >
          Fix security.semgrep in ~/.overdeck/config.yaml: {loadError}
        </div>
        <OutsideFoldersPanel />
      </section>
    );
  }

  const enabled = settings?.enabled === true;
  const rowsDisabled = !enabled || saving;
  const installDisabled = !enabled || installing;

  const selectTier = (tier: 'local' | 'platform') => {
    if (tier === 'local') {
      save({ tier });
      return;
    }
    setConsentToken('');
    setConsentError(null);
    setConsentOpen(true);
  };

  const closeConsent = () => {
    if (confirmingConsent) return;
    setConsentOpen(false);
    setConsentError(null);
    setConsentToken('');
  };

  const confirmPlatform = () => {
    const enteredToken = consentToken.trim();
    if (!settings?.tokenConfigured && enteredToken === '') {
      setConsentError('Add a Semgrep Platform token before continuing.');
      return;
    }
    if (enteredToken !== '' && !SEMGREP_TOKEN_PATTERN.test(enteredToken)) {
      setConsentError('The token must be exactly 64 lower-case hexadecimal characters.');
      return;
    }
    setConfirmingConsent(true);
    setConsentError(null);
    return saveTierConsent(enteredToken || undefined).then(() => {
      setConsentOpen(false);
      setConsentToken('');
    }).catch((err: unknown) => {
      setConsentError(err instanceof Error ? err.message : String(err));
    }).finally(() => {
      setConfirmingConsent(false);
    });
  };

  const saveToken = () => {
    const token = tokenDraft.trim();
    if (!SEMGREP_TOKEN_PATTERN.test(token)) {
      setTokenError('The token must be exactly 64 lower-case hexadecimal characters.');
      return;
    }
    setTokenError(null);
    save({ token });
    setTokenDraft('');
  };

  return (
    <section {...settingsPlaceProps('security')} className="py-6 scroll-mt-4">
      {header}
      <p className="text-xs text-muted-foreground mb-4">
        Opt-in static analysis with a managed Semgrep CLI. Gate, severity, rule configs and timeout
        apply to the next verification run. The MCP server and edit hook apply to agent sessions
        started after the change. Per-project gate overrides are in each project&apos;s Project settings.
      </p>
      <div className="space-y-1">
        <SettingsRow
          label="Semgrep"
          description={enabled ? undefined : 'Off: nothing is installed or run.'}
        >
          <Switch
            checked={enabled}
            disabled={saving}
            label="Enable Semgrep"
            testId="semgrep-enabled-toggle"
            onChange={(next) => save({ enabled: next })}
          />
        </SettingsRow>

        <SettingsRow label="Scan policy" description="Local rules or your Semgrep Platform policy.">
          <select
            aria-label="Scan policy"
            data-testid="semgrep-tier-select"
            value={settings?.tier ?? 'local'}
            disabled={rowsDisabled}
            onChange={(event) => selectTier(event.target.value as 'local' | 'platform')}
            className="rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground disabled:opacity-50"
          >
            <option value="local">Local</option>
            <option value="platform">Semgrep Platform</option>
          </select>
        </SettingsRow>

        {settings?.tier === 'platform' && (
          <SettingsRow
            label="Platform token"
            description={settings.tokenSource === 'environment'
              ? 'Configured through SEMGREP_APP_TOKEN. Replace or remove it in the dashboard environment.'
              : settings.tokenSource === 'config'
                ? 'Stored in ~/.overdeck/config.yaml.'
                : 'No Platform token is configured.'}
          >
            {settings.tokenSource === 'environment' ? (
              <span data-testid="semgrep-token-source" className="text-xs text-muted-foreground">Environment</span>
            ) : (
              <div className="flex items-center gap-2">
                <input
                  type="password"
                  aria-label={settings.tokenConfigured ? 'Replacement Platform token' : 'Platform token'}
                  data-testid="semgrep-token-input"
                  value={tokenDraft}
                  disabled={saving}
                  onChange={(event) => setTokenDraft(event.target.value)}
                  placeholder={settings.tokenConfigured ? 'Paste replacement token' : 'Paste token'}
                  className="w-56 rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground disabled:opacity-50"
                />
                <button
                  type="button"
                  data-testid="semgrep-token-save"
                  disabled={saving || tokenDraft.trim() === ''}
                  onClick={saveToken}
                  className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground disabled:opacity-50 hover:bg-muted/30"
                >
                  {settings.tokenConfigured ? 'Replace' : 'Save'}
                </button>
                {settings.tokenSource === 'config' && (
                  <button
                    type="button"
                    data-testid="semgrep-token-remove"
                    disabled={saving}
                    onClick={() => { setTokenError(null); save({ token: null }); }}
                    className="rounded-md border border-border bg-background px-2 py-1 text-xs text-destructive disabled:opacity-50 hover:bg-muted/30"
                  >
                    Remove
                  </button>
                )}
              </div>
            )}
          </SettingsRow>
        )}

        <SettingsRow label="Managed install">
          <div className="flex flex-col items-end gap-1">
            <div className="flex items-center gap-2">
              <span
                data-testid="semgrep-install-status"
                className={installed === true ? 'text-success text-xs' : 'text-muted-foreground text-xs'}
              >
                {installStatusText(enabled, installed, installing, settings?.pinnedVersion ?? '', installStatusError)}
              </span>
              {installStatusError ? (
                <button
                  type="button"
                  data-testid="semgrep-install-status-retry"
                  disabled={installStatusFetching}
                  onClick={retryInstallStatus}
                  className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground disabled:opacity-50 hover:bg-muted/30"
                >
                  {installStatusFetching ? 'Retrying…' : 'Retry'}
                </button>
              ) : installed !== true && (
                <button
                  type="button"
                  data-testid="semgrep-install-button"
                  disabled={installDisabled}
                  onClick={install}
                  className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground disabled:opacity-50 hover:bg-muted/30"
                >
                  {installing ? 'Installing… this can take several minutes' : `Install Semgrep ${settings?.pinnedVersion ?? ''}`}
                </button>
              )}
            </div>
            {installMessage && (
              <span data-testid="semgrep-install-message" className="text-muted-foreground text-xs">{installMessage}</span>
            )}
          </div>
        </SettingsRow>

        <SettingsRow label="Gate mode">
          <select
            aria-label="Gate mode"
            data-testid="semgrep-gate-select"
            value={settings?.gate ?? 'advisory'}
            disabled={rowsDisabled}
            onChange={(event) => save({ gate: event.target.value as 'off' | 'advisory' | 'blocking' })}
            className="rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground disabled:opacity-50"
          >
            <option value="off">Off</option>
            <option value="advisory">Advisory</option>
            <option value="blocking">Blocking</option>
          </select>
        </SettingsRow>

        <SettingsRow label="Minimum severity">
          <select
            aria-label="Minimum severity"
            data-testid="semgrep-severity-select"
            value={settings?.severity ?? 'ERROR'}
            disabled={rowsDisabled}
            onChange={(event) => save({ severity: event.target.value as 'INFO' | 'WARNING' | 'ERROR' })}
            className="rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground disabled:opacity-50"
          >
            <option value="INFO">INFO</option>
            <option value="WARNING">WARNING</option>
            <option value="ERROR">ERROR</option>
          </select>
        </SettingsRow>

        <SettingsRow label="Rule configs" description="One registry id or rule path per line.">
          <ConfigsField
            value={settings?.configs}
            disabled={rowsDisabled}
            onSave={(configs) => save({ configs })}
            onError={setClientError}
          />
        </SettingsRow>

        <SettingsRow label="Scan timeout (seconds)">
          <TimeoutField
            value={settings?.timeout_seconds}
            disabled={rowsDisabled}
            onSave={(timeout_seconds) => save({ timeout_seconds })}
            onError={setClientError}
          />
        </SettingsRow>

        <SettingsRow label="MCP server for agents">
          <Switch
            checked={settings?.mcp === true}
            disabled={rowsDisabled}
            label="Enable the Semgrep MCP server for agents"
            testId="semgrep-mcp-toggle"
            onChange={(next) => save({ mcp: next })}
          />
        </SettingsRow>

        <SettingsRow label="Post-edit scan hook">
          <Switch
            checked={settings?.edit_hook === true}
            disabled={rowsDisabled}
            label="Enable the post-edit Semgrep scan hook"
            testId="semgrep-edit-hook-toggle"
            onChange={(next) => save({ edit_hook: next })}
          />
        </SettingsRow>
      </div>

      {(serverError || clientError || tokenError) && (
        <p role="alert" data-testid="semgrep-settings-error" className="text-destructive text-xs mt-2">
          {serverError ?? clientError ?? tokenError}
        </p>
      )}

      <OutsideFoldersPanel />

      {consentOpen && (
        <Modal
          title="Use Semgrep Platform policy?"
          description="This changes where scan policy and result context are processed."
          size="default"
          dismissible={!confirmingConsent}
          onClose={closeConsent}
          onSubmit={(event) => { event.preventDefault(); void confirmPlatform(); }}
          pinned={consentError ? (
            <p role="alert" data-testid="semgrep-consent-error" className="text-xs text-destructive">{consentError}</p>
          ) : undefined}
          footer={(
            <>
              <button
                type="button"
                data-testid="semgrep-consent-cancel"
                disabled={confirmingConsent}
                onClick={closeConsent}
                className="rounded-md border border-border bg-background px-3 py-1 text-xs text-foreground disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                data-testid="semgrep-consent-confirm"
                disabled={confirmingConsent}
                className="rounded-md bg-primary px-3 py-1 text-xs text-primary-foreground disabled:opacity-50"
              >
                {confirmingConsent ? 'Enabling…' : 'Enable Platform policy'}
              </button>
            </>
          )}
        >
          <div data-testid="semgrep-consent-disclosure" className="space-y-3 text-xs leading-relaxed text-foreground">
            <p>
              Semgrep Platform fetches your organization&apos;s policies. The OSS-only scan sends finding data and surrounding code context,
              author name and email, the repository identity from origin, feature branch, head and merge-base commits, and the pull request
              number and URL when one exists. It reports a diff scan against that merge base. If Supply Chain is enabled there, dependency
              inventory can also be sent. Local mode sends none of this data.
            </p>
            <p>
              Overdeck scans a disposable isolated clone. It does not enable Semgrep Secrets, proprietary-engine downloads,
              Managed Scanning or source-bundle upload, authenticated MCP, or post-edit Platform scans. The token is sent only
              to the scanner process and never to an agent session.
            </p>
            {!settings?.tokenConfigured && (
              <label className="flex flex-col gap-1">
                <span>Semgrep Platform token</span>
                <input
                  autoFocus
                  type="password"
                  aria-label="Semgrep Platform token"
                  data-testid="semgrep-consent-token"
                  value={consentToken}
                  disabled={confirmingConsent}
                  onChange={(event) => setConsentToken(event.target.value)}
                  className="rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground disabled:opacity-50"
                />
              </label>
            )}
          </div>
        </Modal>
      )}
    </section>
  );
}
