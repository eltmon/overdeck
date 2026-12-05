import { selectPlanUsage, useDashboardStore } from '../../../lib/store';
import { usePlanUsagePrefs } from '../../plan-usage/usePlanUsagePrefs';
import { Toggle } from '../Shared/Toggle';
import { type SettingsConfig } from '../types';

interface UsageSectionProps {
  formData: SettingsConfig;
  onSettingsChange: (next: SettingsConfig, opts?: { debounce?: boolean }) => void;
}

const ROW = 'list-row flex items-center justify-between gap-4 px-4 py-3 rounded-lg';
const PROVIDERS = [{ id: 'claude', name: 'Claude' }, { id: 'codex', name: 'Codex' }];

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
 */
export function UsageSection({ formData, onSettingsChange }: UsageSectionProps) {
  const [prefs, setPrefs] = usePlanUsagePrefs();
  const snapshot = useDashboardStore(selectPlanUsage);
  const providers = snapshot && snapshot.providers.length > 0
    ? snapshot.providers.map((provider) => ({ id: provider.id, name: provider.name }))
    : PROVIDERS;
  const claudePolling = formData.usage?.claude_polling ?? true;
  const refreshMinutes = formData.usage?.refresh_minutes ?? 5;
  const setUsage = (patch: NonNullable<SettingsConfig['usage']>) =>
    onSettingsChange({ ...formData, usage: { ...formData.usage, ...patch } });

  return (
    <section id="usage" className="py-6 scroll-mt-4">
      <h2 className="text-foreground text-base font-semibold tracking-tight mb-4">Usage</h2>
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

        <div className={ROW}>
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">Show in the sidebar</span>
            <p className="text-xs text-muted-foreground mt-0.5">Hidden providers still appear in the Usage popover.</p>
          </div>
          <div className="flex shrink-0 items-center gap-3 text-xs">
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
      </div>
    </section>
  );
}
