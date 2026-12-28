/**
 * Settings → Security → Agent isolation (PAN-6196): the `agents.isolation` controls,
 * backed by the dedicated settings door (`GET`/`PUT /api/agent-isolation/settings`).
 * Rendered as its own section directly after SecuritySection (D-4), never nested inside
 * it, so it stays visible even when Semgrep's config fails to load.
 */
import { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { SettingsRow } from '../primitives';
import { Toggle } from '../Shared/Toggle';
import { useAgentIsolationSettings, type AgentIsolationValueSource } from '../hooks/useAgentIsolationSettings';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { settingsPlaceProps } from '../settingsPlace';

const DOCS_HREF = 'https://overdeck.ai/configuration/agent-isolation#what-it-blocks-and-what-it-costs';

const LIMITATIONS = [
  'Agents cannot push over SSH, so projects with SSH remotes cannot deliver.',
  'Agents may fail to record a branch upstream, and pan task done then refuses items.',
  'Sandbox placeholder files (.bashrc, .gitconfig, …) can show up as untracked and block pan done.',
  'npm run lint:skills fails inside the sandbox.',
  'Changing this setting does not restart running agents.',
];

function sourceLabel(source: AgentIsolationValueSource): string {
  return source === 'config' ? 'From config.yaml' : 'Code default (not set in config.yaml)';
}

function SourceLabel({ testId, source }: { testId: string; source: AgentIsolationValueSource }) {
  return (
    <span data-testid={testId} className="text-[11px] text-muted-foreground">
      {sourceLabel(source)}
    </span>
  );
}

function AllowWriteField({ value, disabled, onSave }: {
  value: string[];
  disabled: boolean;
  onSave: (next: string[]) => void;
}) {
  const [lastValue, setLastValue] = useState(value);
  const [draft, setDraft] = useState(value.join('\n'));
  if (value !== lastValue) {
    setLastValue(value);
    setDraft(value.join('\n'));
  }
  const commit = () => {
    const next = draft.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    if (JSON.stringify(next) !== JSON.stringify(value)) onSave(next);
    setDraft(next.join('\n'));
  };
  return (
    <textarea
      aria-label="Extra writable paths"
      data-testid="agent-isolation-allow-write-input"
      value={draft}
      disabled={disabled}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      rows={3}
      className="w-64 rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground disabled:opacity-50"
    />
  );
}

export function AgentIsolationSection() {
  const { settings, loadError, save, saving, serverError } = useAgentIsolationSettings();

  const header = (
    <h3 className="text-foreground text-base font-semibold tracking-tight mb-4 flex items-center gap-2">
      <ShieldCheck className="w-4 h-4 text-muted-foreground" />
      {settingsPlaceLabel('agent-isolation')}
    </h3>
  );

  if (loadError) {
    return (
      <section {...settingsPlaceProps('agent-isolation')} className="py-6 scroll-mt-4">
        {header}
        <div
          data-testid="agent-isolation-load-error"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive"
        >
          Fix agents.isolation in ~/.overdeck/config.yaml: {loadError}
        </div>
      </section>
    );
  }

  const rowsDisabled = saving || !settings;

  return (
    <section {...settingsPlaceProps('agent-isolation')} className="py-6 scroll-mt-4">
      {header}

      <p data-testid="agent-isolation-explainer" className="text-muted-foreground text-xs mb-3">
        Agent isolation gives pipeline agents (work, review, test, plan and the rest) their own token and runs
        Claude Code agents in an OS sandbox, so they cannot read your credentials or act as you on the
        dashboard. Your own conversations and the Flywheel are never isolated.
      </p>
      <p data-testid="agent-isolation-launch-note" className="text-muted-foreground text-xs mb-3">
        Changes apply to agents launched after you save. Running agents keep their sandbox until they restart;
        turning isolation off also makes the dashboard trust them as local callers right away.
      </p>

      {serverError && (
        <p role="alert" data-testid="agent-isolation-error" className="text-xs text-destructive mb-3">
          {serverError}
        </p>
      )}

      <SettingsRow label="Isolate pipeline agents">
        <div className="flex flex-col items-end gap-1">
          <Toggle
            checked={settings?.enabled === true}
            disabled={rowsDisabled}
            ariaLabel="Isolate pipeline agents"
            onChange={(checked) => save({ enabled: checked })}
          />
          {settings && <SourceLabel testId="agent-isolation-source-enabled" source={settings.sources.enabled} />}
        </div>
      </SettingsRow>

      <SettingsRow label="Allow the Docker socket" description="Root-equivalent on most hosts.">
        <div className="flex flex-col items-end gap-1">
          <Toggle
            checked={settings?.allow_docker === true}
            disabled={rowsDisabled}
            ariaLabel="Allow the Docker socket"
            onChange={(checked) => save({ allow_docker: checked })}
          />
          {settings && <SourceLabel testId="agent-isolation-source-allow_docker" source={settings.sources.allow_docker} />}
        </div>
      </SettingsRow>

      <SettingsRow label="Extra writable paths" description="One absolute or ~/ path per line." vertical>
        <div className="flex flex-col gap-1">
          <AllowWriteField
            value={settings?.allow_write ?? []}
            disabled={rowsDisabled}
            onSave={(next) => save({ allow_write: next })}
          />
          {settings && <SourceLabel testId="agent-isolation-source-allow_write" source={settings.sources.allow_write} />}
        </div>
      </SettingsRow>

      {settings && settings.ignored_allow_write.length > 0 && (
        <ul data-testid="agent-isolation-ignored" className="text-xs text-muted-foreground px-4 mt-1 space-y-0.5">
          {settings.ignored_allow_write.map(({ entry, reason }) => (
            <li key={entry}>{entry} — {reason}</li>
          ))}
        </ul>
      )}

      <div className="mt-4 px-4">
        <p className="text-foreground text-sm font-medium mb-1">Known limitations</p>
        <ul data-testid="agent-isolation-limitations" className="text-muted-foreground text-xs list-disc pl-4 space-y-0.5">
          {LIMITATIONS.map((limitation) => (
            <li key={limitation}>{limitation}</li>
          ))}
        </ul>
        <a
          data-testid="agent-isolation-docs-link"
          href={DOCS_HREF}
          target="_blank"
          rel="noreferrer"
          className="text-xs text-primary hover:underline mt-2 inline-block"
        >
          What it blocks, what it costs, and current status
        </a>
      </div>
    </section>
  );
}
