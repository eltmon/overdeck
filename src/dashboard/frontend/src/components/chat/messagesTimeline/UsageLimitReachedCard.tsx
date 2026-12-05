/**
 * PAN-6057 WI-13: a held session whose limit was found in its transcript or
 * pane text (Codex, ACP, Kimi Code, or Claude Code without its menu). Claude
 * Code's own menu keeps PaneChoiceCard's UsageLimitCard. Copy follows the
 * approved mockup (state c-limit).
 */
import { memo, useState } from 'react';
import { ExternalLink, Gauge } from 'lucide-react';
import type { UsageLimitHoldEntry } from '@overdeck/contracts';
import { selectPlanUsage, useDashboardStore } from '../../../lib/store';
import { formatClock, formatDuration, minutesToReset } from '../../plan-usage/usageFormat';
import { useNow } from '../../plan-usage/useNow';
import { LIMIT_BUTTON, UsageLimitActions } from '../UsageLimitActions';

/** PAN-6057 WI-15: Codex's usage page (plan-capacity.ts), when the snapshot has no URL. */
const CHATGPT_MANAGE_USAGE_URL = 'https://chatgpt.com/#settings/Usage';

export function adminRequestText(nowMs: number): string {
  const date = new Date(nowMs).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  return `Please raise our ChatGPT workspace's limit for using the plan in other apps (Codex). I hit it on ${date}.`;
}

/** WI-15: ChatGPT caps that a wait does not clear — a workspace limit or used-up credits. */
function ChatGptCapActions({ variant, manageUsageUrl, nowMs }: { variant: 'workspace-cap' | 'credits-depleted'; manageUsageUrl: string; nowMs: number }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      {variant === 'workspace-cap' && (
        <button
          type="button"
          className={LIMIT_BUTTON}
          onClick={() => void navigator.clipboard.writeText(adminRequestText(nowMs)).then(() => setCopied(true), () => undefined)}
        >
          {copied ? 'Copied' : 'Copy request for admin'}
        </button>
      )}
      <a className={LIMIT_BUTTON} href={manageUsageUrl} target="_blank" rel="noreferrer">
        Manage usage <ExternalLink size={11} />
      </a>
    </div>
  );
}

const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex' };
const WINDOW_WORDS: Record<UsageLimitHoldEntry['window'], string> = { session: '5-hour', weekly: 'weekly', other: 'usage' };

export interface UsageLimitReachedCardProps {
  entry: UsageLimitHoldEntry;
  /** WI-14: Switch model / Hand off, for conversations. */
  handoffActions?: React.ReactNode;
}

export const UsageLimitReachedCard = memo(function UsageLimitReachedCard({ entry, handoffActions }: UsageLimitReachedCardProps) {
  const nowMs = useNow();
  const providerEntry = useDashboardStore((state) => selectPlanUsage(state)?.providers.find((p) => p.id === entry.provider) ?? null);
  const plan = providerEntry?.plan ?? null;
  const variant = entry.variant ?? null;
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
        <span>{variant === 'workspace-cap' ? 'ChatGPT usage limit reached' : 'Usage limit reached'}</span>
      </div>
      {variant && (
        <p className="mt-1 text-[13.5px]" data-testid="usage-limit-variant">
          {variant === 'workspace-cap'
            ? "You've reached your workspace's limit for using your ChatGPT plan in other apps."
            : 'Your ChatGPT credits are used up.'}
        </p>
      )}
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
      {variant && (
        <ChatGptCapActions variant={variant} manageUsageUrl={providerEntry?.manageUsageUrl ?? CHATGPT_MANAGE_USAGE_URL} nowMs={nowMs} />
      )}
      <div className="mt-3">
        <UsageLimitActions entry={entry} nowMs={nowMs} handoffActions={handoffActions} />
      </div>
    </div>
  );
});
