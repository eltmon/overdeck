/**
 * PAN-6057 WI-13: a held session whose limit was found in its transcript or
 * pane text (Codex, ACP, Kimi Code, or Claude Code without its menu). Claude
 * Code's own menu keeps PaneChoiceCard's UsageLimitCard. Copy follows the
 * approved mockup (state c-limit).
 */
import { memo } from 'react';
import { Gauge } from 'lucide-react';
import type { UsageLimitHoldEntry } from '@overdeck/contracts';
import { selectPlanUsage, useDashboardStore } from '../../../lib/store';
import { formatClock, formatDuration, minutesToReset } from '../../plan-usage/usageFormat';
import { useNow } from '../../plan-usage/useNow';
import { UsageLimitActions } from '../UsageLimitActions';

const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex' };
const WINDOW_WORDS: Record<UsageLimitHoldEntry['window'], string> = { session: '5-hour', weekly: 'weekly', other: 'usage' };

export interface UsageLimitReachedCardProps {
  entry: UsageLimitHoldEntry;
  /** WI-14: Switch model / Hand off, for conversations. */
  handoffActions?: React.ReactNode;
}

export const UsageLimitReachedCard = memo(function UsageLimitReachedCard({ entry, handoffActions }: UsageLimitReachedCardProps) {
  const nowMs = useNow();
  const plan = useDashboardStore((state) => selectPlanUsage(state)?.providers.find((p) => p.id === entry.provider)?.plan ?? null);
  const provider = entry.provider ? `${PROVIDER_NAMES[entry.provider] ?? entry.provider}${plan ? ` ${plan}` : ''}` : null;
  const minutes = minutesToReset(entry.resetsAt, nowMs);
  const limit = `${WINDOW_WORDS[entry.window]} limit`;
  return (
    <div
      className="my-3 overflow-hidden rounded-lg border border-border border-l-[3px] border-l-[var(--warning)] bg-card px-4 py-3 text-[14px]"
      data-component="usage-limit-reached-card"
    >
      <div className="flex items-center gap-2 font-medium">
        <Gauge size={14} className="flex-none text-[var(--warning-foreground)]" />
        <span>Usage limit reached</span>
      </div>
      <div className="mt-1 text-[13.5px] text-muted-foreground" data-testid="usage-limit-reached-body">
        {provider ? `${provider} · ${limit}` : `${limit[0]!.toUpperCase()}${limit.slice(1)}`} ·{' '}
        {entry.resetsAt ? (
          <>
            Resets at <span className="font-mono-ui text-foreground">{formatClock(entry.resetsAt, nowMs)}</span>{' '}
            (in <span className="font-mono-ui">{formatDuration(minutes)}</span>)
          </>
        ) : (
          'Reset time unknown.'
        )}
      </div>
      <div className="mt-3">
        <UsageLimitActions entry={entry} nowMs={nowMs} handoffActions={handoffActions} />
      </div>
    </div>
  );
});
