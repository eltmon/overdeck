/** Settings → Browser → Engine (PAN-6039 WI-40). */
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { getBrowserHostStatus } from '../../../lib/browserTabsApi';
import { useBrowserSettings, useWriteBrowserSettings } from './browserSettingsApi';

const SETUP_COMMAND = 'pan browser setup';
const INPUT_CLASS =
  'h-8 w-full max-w-sm rounded-md border border-border bg-background px-2.5 text-sm text-foreground';

function Row({ label, help, children }: { label: string; help?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-3">
      <div className="min-w-0">
        <span className="text-sm font-medium text-foreground">{label}</span>
        {help && <p className="mt-0.5 text-xs text-muted-foreground">{help}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

function ExecutableOverride({
  initialValue,
  disabled,
  onSave,
}: {
  initialValue: string;
  disabled: boolean;
  onSave: (value: string) => void;
}) {
  const [value, setValue] = useState(initialValue);
  return (
    <input
      aria-label="Executable override"
      className={INPUT_CLASS}
      value={value}
      placeholder="Use the installed engine"
      disabled={disabled}
      onChange={(event) => setValue(event.target.value)}
      onBlur={(event) => onSave(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
      }}
    />
  );
}

export function EnginePanel() {
  const status = useQuery({ queryKey: ['browser', 'status'], queryFn: getBrowserHostStatus, staleTime: 30_000 });
  const settings = useBrowserSettings();
  const write = useWriteBrowserSettings();
  const saveExecutable = (value: string) => {
    const next = value.trim() || null;
    if (next !== (settings.data?.executable ?? null)) write.mutate({ executable: next });
  };

  return (
    <div>
      <Row
        label="Status"
        help={
          status.data?.engine.ok === false
            ? 'The browser engine is not installed on this machine.'
            : 'The browser engine runs headless on this machine and streams each tab to the pane.'
        }
      >
        {status.isPending ? (
          <span className="text-xs text-muted-foreground">Loading…</span>
        ) : status.data?.engine.ok === false ? (
          <>
            <code className="rounded bg-muted px-2 py-1 text-xs">{SETUP_COMMAND}</code>
            <button
              type="button"
              className="rounded-md border border-border px-2.5 py-1 text-xs text-foreground"
              onClick={() => void navigator.clipboard?.writeText(SETUP_COMMAND)}
            >
              Copy
            </button>
          </>
        ) : status.data?.engine.ok === true ? (
          <span className="text-xs text-muted-foreground">
            Chromium {status.data.engine.version ?? 'unknown'} · {status.data.engine.provider} ·{' '}
            {status.data.engine.running ? 'running' : 'ready'}
          </span>
        ) : null}
      </Row>

      <Row label="Executable override" help={`Leave empty to use the browser engine that ${SETUP_COMMAND} installed.`}>
        <ExecutableOverride
          key={settings.data?.executable ?? ''}
          initialValue={settings.data?.executable ?? ''}
          disabled={!settings.data || write.isPending}
          onSave={saveExecutable}
        />
      </Row>

      <Row label="Open tabs" help="Tabs agents open count toward their own limit.">
        <span className="text-xs text-muted-foreground">
          {status.data ? `${status.data.tabs.total} of ${status.data.tabs.maxTabs}` : '—'}
        </span>
      </Row>

      {(status.error ?? settings.error ?? write.error) && (
        <p className="text-xs text-destructive">{(status.error ?? settings.error ?? write.error)!.message}</p>
      )}
    </div>
  );
}
