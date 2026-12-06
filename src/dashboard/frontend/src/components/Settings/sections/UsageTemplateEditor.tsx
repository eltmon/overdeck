/**
 * PAN-6055 (O13, D-11): Settings → Usage chip text template editor. The
 * template is this viewer's display pref (localStorage); empty means the
 * built-in chip. The preview renders it against the first provider that
 * reports usage, else a sample Claude Max 20x reading.
 */
import type { PlanUsageProvider } from '@overdeck/contracts';

import { selectPlanUsage, useDashboardStore } from '../../../lib/store';
import { Button } from '../../primitives/Button';
import { activeAccount } from '../../plan-usage/usageFormat';
import { renderUsageTemplate } from '../../plan-usage/usageTemplate';
import { useNow } from '../../plan-usage/useNow';
import { usePlanUsagePrefs } from '../../plan-usage/usePlanUsagePrefs';

const PLACEHOLDERS = ['{provider}', '{plan}', '{5h}', '{7d}', '{30d}', '{fable}', '{buckets}', '{balance}', '{5h.reset}', '{7d.resetAt}'];

function sampleProvider(nowMs: number): PlanUsageProvider {
  const window = (id: string, kind: 'session' | 'weekly' | 'scoped', usedPercent: number, minutes: number) => ({
    id,
    kind,
    label: id,
    shortLabel: id,
    usedPercent,
    resetsAt: new Date(nowMs + minutes * 60_000).toISOString(),
    windowMinutes: kind === 'session' ? 300 : 10_080,
    modelScope: kind === 'scoped' ? 'Fable' : null,
    limitReached: false,
  });
  return {
    id: 'claude',
    name: 'Claude',
    plan: 'Max 20x',
    planLong: 'Claude Max 20x',
    manageUsageUrl: null,
    activeAccountKey: 'claude:native',
    preferredAccountKey: null,
    accounts: [{
      key: 'claude:native', provider: 'claude', label: 'Claude Code sign-in', email: null, isNative: true, plan: 'Max 20x',
      status: 'ok', error: null, stale: false, source: 'oauth', checkedAt: null, lastGoodAt: null,
      windows: [window('session', 'session', 42, 234), window('weekly', 'weekly', 18, 3 * 1440), window('fable', 'scoped', 7, 3 * 1440)],
      credits: null, breakdown: [], routingRank: null, resetCredits: null, needsSignIn: false,
    }],
  };
}

export function UsageTemplateEditor() {
  const [prefs, setPrefs] = usePlanUsagePrefs();
  const snapshot = useDashboardStore(selectPlanUsage);
  const nowMs = useNow();
  const reporting = snapshot?.providers.find((provider) => activeAccount(provider)?.status === 'ok') ?? sampleProvider(nowMs);
  const preview = renderUsageTemplate(prefs.template, reporting, prefs.unit, nowMs);

  return (
    <div className="list-row rounded-lg px-4 py-3" data-testid="usage-template-editor">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <label htmlFor="usage-template" className="text-sm font-medium text-foreground">Chip text</label>
          <p className="text-xs text-muted-foreground mt-0.5">Leave empty to use Overdeck&apos;s built-in format.</p>
        </div>
        <Button variant="ghost" size="sm" onClick={() => setPrefs({ template: '' })} disabled={prefs.template === ''}>Reset</Button>
      </div>
      <input
        id="usage-template"
        type="text"
        spellCheck={false}
        className="mt-2 w-full rounded-md border border-input bg-background px-2 py-1.5 font-mono-ui text-xs text-foreground"
        placeholder="{provider}[ · 5h {5h}][ · wk {7d}]"
        value={prefs.template}
        onChange={(event) => setPrefs({ template: event.target.value })}
      />
      <p className="mt-1.5 text-[11.5px] text-muted-foreground">
        Placeholders: <span className="font-mono-ui">{PLACEHOLDERS.join(' ')}</span>. Text in [ ] is left out when a value inside it is missing.
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        Preview: <span className="font-mono-ui text-foreground" data-testid="usage-template-preview">{preview || 'built-in chip'}</span>
      </p>
    </div>
  );
}
