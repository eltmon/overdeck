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
import { resolveNewConversationModel, type FallbackFrom } from '../../lib/fallbackModel';
import { ensureDefaultConversationModel } from './defaultConversationModel';
import { selectPlanUsage, useDashboardStore } from '../../lib/store';
import { useSettingsQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { usageSettingsFrom } from '../plan-usage/useUsageSettings';
import { formatClock } from '../plan-usage/usageFormat';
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
}

export function FallbackModelNotice({ model, harness, onModelChange }: FallbackModelNoticeProps) {
  const { data: settings, isFetched } = useSettingsQuery();
  const snapshot = useDashboardStore(selectPlanUsage);
  const decided = useRef(false);
  const [applied, setApplied] = useState<{ fallback: string; from: FallbackFrom } | null>(null);
  const [closed, setClosed] = useState(false);
  // The drafts reset their model to the server's default once it loads; decide after that, through
  // a state update, so the decision sees the settled default instead of being overwritten by it.
  const [defaultsSettled, setDefaultsSettled] = useState(false);
  useEffect(() => {
    let live = true;
    void ensureDefaultConversationModel().then(() => { if (live) setDefaultsSettled(true); });
    return () => { live = false; };
  }, []);

  // Decide once, when the settings and the default model have loaded: the draft starts on the fallback or stays as it is.
  useEffect(() => {
    if (decided.current || !isFetched || !defaultsSettled || !model) return;
    decided.current = true;
    const nowMs = Date.now();
    const { model: next, fallbackFrom } = resolveNewConversationModel({
      defaultModel: model,
      harness: harness ?? null,
      fallbackModel: usageSettingsFrom(settings).fallbackModel,
      snapshot,
      nowMs,
    });
    if (!fallbackFrom) return;
    onModelChange(next);
    setApplied({ fallback: next, from: fallbackFrom });
  }, [isFetched, defaultsSettled, settings, snapshot, model, harness, onModelChange]);

  // The composer's ModelPicker re-selects the stored default once after its model list loads.
  // When the draft snaps back to the default that way (not through "Use <default>"), put the
  // fallback back once; a second change is the operator's own pick and stays.
  const reapplied = useRef(false);
  useEffect(() => {
    if (!applied || closed || reapplied.current || model !== applied.from.model) return;
    reapplied.current = true;
    onModelChange(applied.fallback);
  }, [applied, closed, model, onModelChange]);

  if (!applied || closed || model !== applied.fallback || isDismissed(applied.from)) return null;
  const { from } = applied;
  const reset = from.resetsAt ? ` · resets ${formatClock(from.resetsAt, Date.now())}` : '';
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
