import type { PlanUsageSetup } from '@overdeck/contracts';
import { useEffect, useId, useState } from 'react';

import { selectPlanUsage, useDashboardStore } from '../../../lib/store';
import { ModelSelect, useAvailableModels } from '../../shared/ModelPicker';
import { usageSettingsFrom } from '../../plan-usage/useUsageSettings';
import { usePlanUsagePrefs } from '../../plan-usage/usePlanUsagePrefs';
import { Toggle } from '../Shared/Toggle';
import { type SettingsConfig } from '../types';
import { UsageAccessList } from './UsageAccessList';
import { UsageCredentialsList } from './UsageCredentialsList';
import { loadUsageSetup } from './usageSetupApi';
import { UsageSourcesList } from './UsageSourcesList';
import { UsageTemplateEditor } from './UsageTemplateEditor';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { settingsPlaceProps } from '../settingsPlace';

interface UsageSectionProps {
  formData: SettingsConfig;
  onSettingsChange: (next: SettingsConfig, opts?: { debounce?: boolean }) => void;
}

const ROW = 'list-row flex items-center justify-between gap-4 px-4 py-3 rounded-lg';
const PROVIDERS = [{ id: 'claude', name: 'Claude' }, { id: 'codex', name: 'Codex' }];

function SettingRow({ title, detail, titleId, children }: { title: string; detail: string; titleId?: string; children: React.ReactNode }) {
  return (
    <div className={ROW}>
      <div className="min-w-0">
        <span id={titleId} className="text-sm font-medium text-foreground">{title}</span>
        <p className="text-xs text-muted-foreground mt-0.5">{detail}</p>
      </div>
      {children}
    </div>
  );
}

/** PAN-6057 WI-27: the limit settings (`usage:` in config.yaml), mockup lines 187-193. */
function LimitSettingsCard({ formData, setUsage }: {
  formData: SettingsConfig;
  setUsage: (patch: NonNullable<SettingsConfig['usage']>, opts?: { debounce?: boolean }) => void;
}) {
  const usage = usageSettingsFrom(formData);
  const [warnDraft, setWarnDraft] = useState(String(usage.warnPercent));
  // The shared select, not the composer's ModelPicker: that one re-selects the stored default
  // model after it loads, which here would overwrite the saved fallback model.
  const { groups } = useAvailableModels();
  const fallbackLabelId = useId();
  return (
    <div className="mt-6" data-testid="usage-limit-settings">
      <h3 className="px-4 text-sm font-semibold text-foreground mb-2">When a limit is near or reached</h3>
      <div className="space-y-1">
        <SettingRow title="Near-limit warning" detail="Warns in Needs you and the activity log when a plan window reaches this share used.">
          <label className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            <input
              type="number"
              min={50}
              max={99}
              aria-label="Near-limit warning"
              className="w-14 rounded-md border border-border bg-background px-1.5 py-1 font-mono-ui text-foreground"
              value={warnDraft}
              onChange={(event) => {
                setWarnDraft(event.target.value);
                const value = Number(event.target.value);
                if (Number.isInteger(value) && value >= 50 && value <= 99) setUsage({ warn_percent: value }, { debounce: true });
              }}
            />
            % used
          </label>
        </SettingRow>
        <SettingRow title="Notify me near a limit" detail="A desktop notification (and speech, when on) when a window crosses the warning or a session stops on a limit.">
          <Toggle checked={usage.notify} ariaLabel="Notify me near a limit" onChange={(checked) => setUsage({ notify: checked })} />
        </SettingRow>
        <SettingRow title="Continue after a limit resets" detail="At the reset, Overdeck sends &quot;The usage limit has reset; continue where you stopped.&quot; to every conversation and agent that stopped on the limit.">
          <Toggle checked={usage.autoContinue} ariaLabel="Continue after a limit resets" onChange={(checked) => setUsage({ auto_continue: checked })} />
        </SettingRow>
        <SettingRow title="Snooze limited conversations until reset" detail="A conversation that stops on a limit leaves your list until the limit resets.">
          <Toggle checked={usage.snoozeLimited} ariaLabel="Snooze limited conversations until reset" onChange={(checked) => setUsage({ snooze_limited: checked })} />
        </SettingRow>
        <SettingRow titleId={fallbackLabelId} title="Fallback model" detail="Used for new conversations when the default model's plan is out of usage. Off: never substituted.">
          <div className="flex shrink-0 items-center gap-2" data-testid="fallback-model-setting">
            {usage.fallbackModel === null && <span className="text-xs text-muted-foreground">Off ·</span>}
            <ModelSelect label="Fallback model" labelId={fallbackLabelId} value={usage.fallbackModel ?? ''} groups={groups} onChange={(modelId) => setUsage({ fallback_model: modelId })} />
            <button
              type="button"
              aria-pressed={usage.fallbackModel === null}
              disabled={usage.fallbackModel === null}
              className="rounded-md border border-border px-2 py-1 text-xs disabled:opacity-50"
              onClick={() => setUsage({ fallback_model: null })}
            >
              Off
            </button>
          </div>
        </SettingRow>
        <SettingRow title="Compact idle conversations" detail="A Claude Code conversation idle past its 60-minute prompt cache re-reads its whole history on the next message.">
          <Segmented
            label="Compact idle conversations"
            value={usage.idleCompaction}
            options={[
              { value: 'on_return', label: 'When you return' },
              { value: 'before_cache_expiry', label: 'Before the cache expires' },
              { value: 'never', label: 'Never' },
            ]}
            onChange={(idle_compaction) => setUsage({ idle_compaction })}
          />
        </SettingRow>
      </div>
    </div>
  );
}

function Segmented<T extends string | number>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex shrink-0 rounded-md border border-border p-0.5 text-xs">
      {options.map((option) => (
        <button
          key={String(option.value)}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          className={`rounded px-2.5 py-1 ${value === option.value ? 'bg-muted text-foreground' : 'text-muted-foreground'}`}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/**
 * PAN-6054 (FR-8): Settings → Usage. Display prefs (unit, widget style,
 * sidebar providers) are this viewer's, in localStorage; Claude polling and
 * the refresh interval are server config (`usage:` in config.yaml).
 *
 * PAN-6055: the widget's provider list is every provider in the snapshot;
 * usage access and provider keys come from `GET /api/plan-usage/setup`,
 * read on mount and replaced by each change's answer (no polling, NFR-8).
 */
export function UsageSection({ formData, onSettingsChange }: UsageSectionProps) {
  const [prefs, setPrefs] = usePlanUsagePrefs();
  const snapshot = useDashboardStore(selectPlanUsage);
  const [setup, setSetup] = useState<PlanUsageSetup | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    loadUsageSetup().then(
      (body) => { if (live && Array.isArray(body.providers)) setSetup(body); },
      (err: Error) => { if (live) setSetupError(err.message); },
    );
    return () => { live = false; };
  }, []);
  const providers = snapshot && snapshot.providers.length > 0
    ? snapshot.providers.map((provider) => ({ id: provider.id, name: provider.name }))
    : PROVIDERS;
  const claudePolling = formData.usage?.claude_polling ?? true;
  const refreshMinutes = formData.usage?.refresh_minutes ?? 5;
  const zaiSite = formData.usage?.zai_site ?? setup?.zaiSite ?? 'z.ai';
  const setUsage = (patch: NonNullable<SettingsConfig['usage']>, opts?: { debounce?: boolean }) =>
    onSettingsChange({ ...formData, usage: { ...formData.usage, ...patch } }, opts);

  return (
    <section {...settingsPlaceProps('usage')} className="py-6 scroll-mt-4">
      <h2 className="text-foreground text-base font-semibold tracking-tight mb-4">{settingsPlaceLabel('usage')}</h2>
      <div className="space-y-1">
        <div className={ROW}>
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">Show percentages as</span>
            <p className="text-xs text-muted-foreground mt-0.5">The sidebar widget and the Usage popover.</p>
          </div>
          <Segmented
            label="Show percentages as"
            value={prefs.unit}
            options={[{ value: 'used', label: 'Used' }, { value: 'left', label: 'Remaining' }]}
            onChange={(unit) => setPrefs({ unit })}
          />
        </div>

        <div className={ROW}>
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">Widget style</span>
            <p className="text-xs text-muted-foreground mt-0.5">Compact shows one value per provider; Detailed shows every window.</p>
          </div>
          <Segmented
            label="Widget style"
            value={prefs.mode}
            options={[{ value: 'compact', label: 'Compact' }, { value: 'detailed', label: 'Detailed' }]}
            onChange={(mode) => setPrefs({ mode })}
          />
        </div>

        <UsageTemplateEditor />

        <div className="list-row rounded-lg px-4 py-3">
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">Limits readout in the composer</span>
            <p className="text-xs text-muted-foreground mt-0.5">The plan windows beside the context meter in every conversation.</p>
          </div>
          <Toggle
            checked={prefs.composerReadout}
            ariaLabel="Limits readout in the composer"
            onChange={(checked) => setPrefs({ composerReadout: checked })}
          />
        </div>

        <div className={ROW}>
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">Providers in the widget</span>
            <p className="text-xs text-muted-foreground mt-0.5">Hidden providers, and providers that are not set up, still appear in the Usage popover.</p>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs @md:grid-cols-3" data-testid="usage-widget-providers">
            {providers.map((provider) => (
              <label key={provider.id} className="inline-flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={!prefs.hidden.includes(provider.id)}
                  onChange={(event) => setPrefs({
                    hidden: event.target.checked
                      ? prefs.hidden.filter((id) => id !== provider.id)
                      : [...prefs.hidden, provider.id],
                  })}
                />
                {provider.name}
              </label>
            ))}
          </div>
        </div>

        <div className={ROW}>
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">Ask before using a Codex reset credit</span>
            <p className="text-xs text-muted-foreground mt-0.5">Reset now in the Codex usage drill-in shows a confirmation first. A credit, once used, cannot be given back.</p>
          </div>
          <Toggle
            checked={prefs.confirmResetCredit}
            ariaLabel="Ask before using a Codex reset credit"
            onChange={(checked) => setPrefs({ confirmResetCredit: checked })}
          />
        </div>

        <div className={ROW}>
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">Check Claude usage from the server</span>
            <p className="text-xs text-muted-foreground mt-0.5">
              Uses your Claude Code sign-in to read 5-hour and weekly limits every few minutes. Off: only live terminal readings from Claude Code sessions.
            </p>
          </div>
          <Toggle
            checked={claudePolling}
            ariaLabel="Check Claude usage from the server"
            onChange={(checked) => setUsage({ claude_polling: checked })}
          />
        </div>

        <div className={ROW}>
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">Refresh every</span>
            <p className="text-xs text-muted-foreground mt-0.5">Background checks run while an agent or conversation is active, or the usage widget was opened or refreshed in the last 30 minutes. They never use model quota.</p>
          </div>
          <Segmented
            label="Refresh every"
            value={refreshMinutes}
            options={[{ value: 5, label: '5 min' }, { value: 15, label: '15 min' }]}
            onChange={(minutes) => setUsage({ refresh_minutes: minutes })}
          />
        </div>

        {!setup && setupError && (
          <p className="px-4 py-3 text-xs text-muted-foreground" role="alert">
            Usage access, provider keys and sources could not be loaded: {setupError}
          </p>
        )}
        {setup && (
          <>
            <UsageAccessList setup={setup} onSetup={setSetup} />
            <UsageCredentialsList setup={setup} onSetup={setSetup} zaiSite={zaiSite} onZaiSite={(site) => setUsage({ zai_site: site })} />
            <UsageSourcesList setup={setup} onSetup={setSetup} />
          </>
        )}
      </div>
      <LimitSettingsCard formData={formData} setUsage={setUsage} />
    </section>
  );
}
