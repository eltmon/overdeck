/**
 * PAN-6057 WI-13: what the operator can do about one held session — resume
 * now, copy the provider's error, snooze the conversation until the reset —
 * and the auto-continue status with its Cancel / Turn on. Shared by the
 * conversation's usage-limit card and, under Claude Code's own menu card, by
 * PaneChoiceCard (without Resume now: the menu covers it).
 */
import { createContext, useContext, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Clock } from 'lucide-react';
import { modelExhaustion, type PlanUsageSnapshot, type UsageLimitHoldEntry } from '@overdeck/contracts';
import { postUsageLimitHoldEntry, USAGE_LIMIT_HOLD_QUERY_KEY } from '../../lib/usageLimitHold';
import { selectPlanUsage, useDashboardStore } from '../../lib/store';
import type { Conversation } from '../CommandDeck/ConversationList';
import { useAvailableModels, type ModelGroup } from '../shared/ModelPicker';
import { formatClock } from '../plan-usage/usageFormat';
import { useUsageSettings } from '../plan-usage/useUsageSettings';

/**
 * PAN-6057 WI-14: the conversation the cards render in (ConversationPanel
 * provides it), so Switch model and Hand off can open the handoff dialog
 * without threading the row through the timeline. Agents have none.
 */
export const UsageLimitConversationContext = createContext<Conversation | null>(null);

/**
 * D-8: a started conversation cannot change model, so Switch model hands off to
 * a new conversation on usage.fallback_model when set and not used up, else on
 * the first picker model whose plan is not used up.
 */
export function switchModelTarget(input: {
  currentModel: string | null;
  fallbackModel: string | null;
  groups: readonly ModelGroup[];
  snapshot: PlanUsageSnapshot | null;
  nowMs: number;
}): string | undefined {
  const { currentModel, fallbackModel, groups, snapshot, nowMs } = input;
  const usable = (model: string) => model !== currentModel && modelExhaustion(snapshot, model, null, nowMs) === null;
  if (fallbackModel && usable(fallbackModel)) return fallbackModel;
  return groups.flatMap((group) => group.models).map((model) => model.id).find(usable);
}

function openHandoff(conversation: Conversation, launchModel?: string): void {
  window.dispatchEvent(new CustomEvent('overdeck:open-fork-modal', {
    detail: { conversation, mode: 'handoff', ...(launchModel ? { launchModel } : {}) },
  }));
}

/** Switch model and Hand off; nothing for an agent or outside a conversation view. */
export function UsageLimitHandoffActions({ entry, nowMs }: { entry: UsageLimitHoldEntry; nowMs: number }) {
  const conversation = useContext(UsageLimitConversationContext);
  if (entry.kind !== 'conversation' || !conversation) return null;
  return <HandoffButtons conversation={conversation} nowMs={nowMs} />;
}

function HandoffButtons({ conversation, nowMs }: { conversation: Conversation; nowMs: number }) {
  const { fallbackModel } = useUsageSettings();
  const { groups } = useAvailableModels();
  const snapshot = useDashboardStore(selectPlanUsage);
  const target = switchModelTarget({ currentModel: conversation.model ?? null, fallbackModel, groups, snapshot, nowMs });
  return (
    <>
      <button
        type="button"
        className={LIMIT_BUTTON}
        title={target ? `Continue in a new conversation on ${target}` : 'Continue in a new conversation on another model'}
        onClick={() => openHandoff(conversation, target)}
      >
        Switch model
      </button>
      <button type="button" className={LIMIT_BUTTON} onClick={() => openHandoff(conversation)}>
        Hand off
      </button>
    </>
  );
}

export const LIMIT_BUTTON =
  'inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-border px-2.5 py-1 text-[12.5px] hover:bg-accent disabled:opacity-50';
const TEXT_LINK = 'text-[12px] underline underline-offset-2 hover:text-foreground disabled:opacity-50';

async function postTriage(name: string, snoozedUntil: string | null): Promise<string | null> {
  try {
    const res = await fetch('/api/conversations/triage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ updates: [{ name, snoozedUntil }] }),
    });
    if (res.ok) return null;
    const body = await res.json().catch(() => null) as { error?: string } | null;
    return body?.error ?? `HTTP ${res.status}`;
  } catch {
    return 'Could not reach the dashboard';
  }
}

/** The auto-continue line: on (with Cancel), off after a Cancel (with Turn on), off, or unknown reset. */
function AutoContinueStatus({ entry, nowMs, busy, onSet }: {
  entry: UsageLimitHoldEntry;
  nowMs: number;
  busy: boolean;
  onSet: (enabled: boolean) => void;
}) {
  const subject = entry.kind === 'agent' ? 'this agent' : 'this conversation';
  let content: React.ReactNode;
  if (entry.resetsAt === null) {
    content = 'Auto-continue needs a reset time';
  } else if (entry.resumeMode === 'auto' && !entry.autoContinueCancelled) {
    content = (
      <>
        Auto-continue is on · Overdeck will continue {subject} at{' '}
        <span className="font-mono-ui">{formatClock(entry.resetsAt, nowMs)}</span> ·{' '}
        <button type="button" className={TEXT_LINK} disabled={busy} onClick={() => onSet(false)}>Cancel</button>
      </>
    );
  } else if (entry.autoContinueCancelled) {
    content = (
      <>
        Auto-continue is off ·{' '}
        <button type="button" className={TEXT_LINK} disabled={busy} onClick={() => onSet(true)}>Turn on</button>
      </>
    );
  } else {
    content = 'Auto-continue is off';
  }
  return (
    <div className="flex items-center gap-1.5 text-[12px] text-muted-foreground" data-testid="usage-limit-auto-continue">
      <Clock size={11} className="flex-none" />
      <span>{content}</span>
    </div>
  );
}

export interface UsageLimitActionsProps {
  entry: UsageLimitHoldEntry;
  nowMs: number;
  /** False under Claude Code's menu card, whose options already resume the session. */
  showResume?: boolean;
  /** PAN-6057 WI-14: Switch model / Hand off buttons, rendered after Resume now. */
  handoffActions?: React.ReactNode;
}

export function UsageLimitActions({ entry, nowMs, showResume = true, handoffActions }: UsageLimitActionsProps) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [snoozed, setSnoozed] = useState(false);
  const [copied, setCopied] = useState(false);
  // Optimistic until the next hold poll confirms it.
  const [cancelled, setCancelled] = useState<boolean | null>(null);
  const shown = cancelled === null
    ? entry
    : { ...entry, autoContinueCancelled: cancelled, resumeMode: cancelled ? 'operator' as const : entry.resumeMode };

  const resetPassed = entry.resetsAt === null || Date.parse(entry.resetsAt) <= nowMs;
  const canSnooze = entry.kind === 'conversation' && entry.resetsAt !== null;

  const run = async (action: () => Promise<string | null>, onOk?: () => void) => {
    setBusy(true);
    setError(null);
    const failure = await action();
    setBusy(false);
    if (failure) setError(failure);
    else onOk?.();
    void queryClient.invalidateQueries({ queryKey: USAGE_LIMIT_HOLD_QUERY_KEY });
  };

  const copyError = async () => {
    try {
      await navigator.clipboard.writeText(entry.message || entry.headline);
      setCopied(true);
    } catch {
      setError('Could not copy to the clipboard');
    }
  };

  return (
    <div className="flex flex-col gap-2" data-testid="usage-limit-actions">
      <div className="flex flex-wrap items-center gap-2">
        {showResume && (
          <button
            type="button"
            className={LIMIT_BUTTON}
            disabled={busy || !resetPassed}
            title={resetPassed ? 'Send the continue message now' : 'The limit has not reset yet'}
            onClick={() => void run(() => postUsageLimitHoldEntry(entry.id, 'resume'))}
          >
            Resume now
          </button>
        )}
        {handoffActions ?? <UsageLimitHandoffActions entry={entry} nowMs={nowMs} />}
        <button type="button" className={LIMIT_BUTTON} onClick={() => void copyError()}>
          {copied ? 'Copied' : 'Copy error'}
        </button>
        {canSnooze && !snoozed && (
          <button
            type="button"
            className={LIMIT_BUTTON}
            disabled={busy}
            onClick={() => void run(() => postTriage(entry.id, entry.resetsAt), () => setSnoozed(true))}
          >
            Snooze until reset
          </button>
        )}
        {canSnooze && snoozed && (
          <button type="button" className={LIMIT_BUTTON} disabled={busy} onClick={() => void run(() => postTriage(entry.id, null), () => setSnoozed(false))}>
            Wake now
          </button>
        )}
      </div>
      <AutoContinueStatus
        entry={shown}
        nowMs={nowMs}
        busy={busy}
        onSet={(enabled) => void run(() => postUsageLimitHoldEntry(entry.id, 'auto-continue', { enabled }), () => setCancelled(!enabled))}
      />
      {error && <p role="alert" className="text-[12px] text-destructive">{error}</p>}
    </div>
  );
}
