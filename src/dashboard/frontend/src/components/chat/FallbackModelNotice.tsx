/**
 * PAN-6057 WI-26: the banner above a new conversation's draft when the
 * default model's plan is used up and usage.fallback_model takes its place
 * (mockup state c-fallback). It switches the draft to the fallback once, says
 * why, and offers the default back. A dismissal is remembered per provider
 * and reset, so the next exhaustion shows it again.
 */
import { useEffect, useRef, useState } from 'react';
import { Info, X } from 'lucide-react';
import { planUsageResetBucket } from '@overdeck/contracts';
import { providerHarnessForModel, resolveNewConversationModel, type FallbackFrom } from '../../lib/fallbackModel';
import { useAvailableModels, type Harness } from '../shared/ModelPicker';
import { ensureDefaultConversationModel } from './defaultConversationModel';
import { selectPlanUsage, useDashboardStore } from '../../lib/store';
import { useSettingsQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { usageSettingsFrom } from '../plan-usage/useUsageSettings';
import { formatClock } from '../plan-usage/usageFormat';
import { useNow } from '../plan-usage/useNow';
import { LIMIT_BUTTON } from './UsageLimitActions';

const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex' };
const DISMISS_PREFIX = 'overdeck.fallbackModelNotice.dismissed';

export function fallbackDismissKey(from: FallbackFrom): string {
  return `${DISMISS_PREFIX}:${from.provider}:${planUsageResetBucket(from.resetsAt)}`;
}

function isDismissed(from: FallbackFrom): boolean {
  try {
    return localStorage.getItem(fallbackDismissKey(from)) === '1';
  } catch {
    return false;
  }
}

export interface FallbackModelNoticeProps {
  /** The draft's model. */
  model: string;
  harness: string | null | undefined;
  onModelChange: (model: string) => void;
  /**
   * For drafts whose harness the model choice does not set (the New conversation dialog): called
   * with the fallback's provider harness when the fallback is applied, and with the draft's own
   * harness when "Use <default>" puts the default back. Drafts on the composer ModelPicker follow
   * the provider default themselves and omit it.
   */
  onHarnessChange?: (harness: Harness) => void;
}

export function FallbackModelNotice({ model, harness, onModelChange, onHarnessChange }: FallbackModelNoticeProps) {
  const { data: settings, isFetched } = useSettingsQuery();
  const { groups } = useAvailableModels();
  const snapshot = useDashboardStore(selectPlanUsage);
  const nowMs = useNow();
  const [decided, setDecided] = useState(false);
  const [applied, setApplied] = useState<{ fallback: string; from: FallbackFrom; harness: string | null } | null>(null);
  const [closed, setClosed] = useState(false);
  // The drafts reset their model to the server's default once it loads; decide after that, so the
  // decision sees the settled default instead of being overwritten by it.
  const [defaultsSettled, setDefaultsSettled] = useState(false);
  useEffect(() => {
    let live = true;
    void ensureDefaultConversationModel().then(() => { if (live) setDefaultsSettled(true); });
    return () => { live = false; };
  }, []);

  // Decide once, when the settings and the default model have loaded (state adjusted during render).
  if (!decided && isFetched && defaultsSettled && model) {
    setDecided(true);
    const { model: next, fallbackFrom } = resolveNewConversationModel({
      defaultModel: model,
      harness: harness ?? null,
      fallbackModel: usageSettingsFrom(settings).fallbackModel,
      snapshot,
      nowMs,
    });
    if (fallbackFrom) setApplied({ fallback: next, from: fallbackFrom, harness: harness ?? null });
  }

  // Put the draft on the fallback. The composer's ModelPicker re-selects the stored default once
  // after its model list loads; put the fallback back that one time too. A later change is the
  // operator's own pick, and "Use <default>" closes the notice, so neither is overridden.
  const pushes = useRef(0);
  useEffect(() => {
    if (!applied || closed || model !== applied.from.model || pushes.current >= 2) return;
    pushes.current += 1;
    onModelChange(applied.fallback);
  }, [applied, closed, model, onModelChange]);

  // The fallback runs on its own provider's harness (resolved once the model list has loaded). Set it
  // once: a harness the operator then picks in the draft is theirs.
  const fallbackHarness = applied && onHarnessChange ? providerHarnessForModel(applied.fallback, groups, settings) : null;
  const harnessSet = useRef(false);
  useEffect(() => {
    if (harnessSet.current || !applied || closed || model !== applied.fallback || !fallbackHarness || !onHarnessChange) return;
    harnessSet.current = true;
    if (harness !== fallbackHarness) onHarnessChange(fallbackHarness);
  }, [applied, closed, model, fallbackHarness, harness, onHarnessChange]);

  if (!applied || closed || model !== applied.fallback || isDismissed(applied.from)) return null;
  const { from } = applied;
  const reset = from.resetsAt ? ` · resets ${formatClock(from.resetsAt, nowMs)}` : '';
  return (
    <div className="mb-2 flex items-start gap-2 rounded-lg border border-border bg-card px-3 py-2 text-[13px]" role="status" data-testid="fallback-model-notice">
      <Info size={14} className="mt-0.5 flex-none text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="font-medium">Using {applied.fallback}</div>
        <div className="text-muted-foreground">
          {PROVIDER_NAMES[from.provider] ?? from.provider} is out of usage for {from.model} ({from.windowLabel}){reset}
        </div>
      </div>
      <button
        type="button"
        className={LIMIT_BUTTON}
        onClick={() => {
          onModelChange(from.model);
          if (onHarnessChange && applied.harness) onHarnessChange(applied.harness as Harness);
          setClosed(true);
        }}
      >
        Use {from.model}
      </button>
      <button
        type="button"
        aria-label="Dismiss"
        className="rounded p-1 text-muted-foreground hover:bg-accent"
        onClick={() => {
          try { localStorage.setItem(fallbackDismissKey(from), '1'); } catch { /* storage unavailable */ }
          setClosed(true);
        }}
      >
        <X size={14} />
      </button>
    </div>
  );
}
