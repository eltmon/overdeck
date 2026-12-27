/**
 * The Usage page's Limits view (PAN-6056 FR-13, mockup `usage.js` limitsView).
 * Reads the plan-usage snapshot from the read model (no polling, NFR-4) and
 * asks the server to refresh at most once every 5 minutes when it opens. One
 * section per visible provider with a card per pooled window, a credits card
 * when any account has credits, and a notice for providers that cannot be
 * read. Limits have no period.
 */
import type { PlanUsageCredits, PlanUsageProvider } from '@overdeck/contracts';
import { TriangleAlert } from 'lucide-react';
import { useEffect } from 'react';

import { openSettingsSection } from '../../../lib/settingsSection';
import { selectPlanUsage, useDashboardStore } from '../../../lib/store';
import { minutesSince, PlanUsageLogo, requestPlanUsageOnOpen } from '../../plan-usage/planUsageShared';
import { activeAccount, formatMoney, unitWord } from '../../plan-usage/usageFormat';
import { useNow } from '../../plan-usage/useNow';
import { usePlanUsagePrefs } from '../../plan-usage/usePlanUsagePrefs';
import { LimitCard } from './LimitCard';
import { poolWindows } from './poolMath';

export const LIMITS_REFRESHED_AT_KEY = 'overdeck.usage.limitsRefreshedAt';
const REFRESH_EVERY_MS = 5 * 60_000;

/** Ask for fresh limits unless this page already did in the last 5 minutes. */
function refreshOnOpen(): void {
  const now = Date.now();
  let last = 0;
  try {
    last = Number(window.localStorage.getItem(LIMITS_REFRESHED_AT_KEY) ?? 0) || 0;
  } catch {
    // Storage blocked: refresh every open.
  }
  if (now - last < REFRESH_EVERY_MS) return;
  try {
    window.localStorage.setItem(LIMITS_REFRESHED_AT_KEY, String(now));
  } catch {
    // Storage blocked.
  }
  requestPlanUsageOnOpen();
}

function isZeroCap(credits: PlanUsageCredits | null): boolean {
  return !!credits && credits.enabled && credits.limit === 0 && !credits.unlimited;
}

function creditsText(credits: PlanUsageCredits): string {
  if (credits.unlimited) return 'Unlimited';
  if (credits.used !== null && credits.limit !== null) return `${formatMoney(credits.used, credits.currency)} of ${formatMoney(credits.limit, credits.currency)}`;
  if (credits.balance !== null) return `${formatMoney(credits.balance, credits.currency)} available`;
  if (credits.used !== null) return `${formatMoney(credits.used, credits.currency)} used`;
  return 'On';
}

function CreditsCard({ provider }: { provider: PlanUsageProvider }) {
  const accounts = provider.accounts.filter((account) => account.credits?.enabled);
  return (
    <div className="rounded-md border border-border bg-card p-3" data-testid={`limit-credits-${provider.id}`}>
      <div className="mb-2 text-xs text-muted-foreground">{accounts[0]?.credits?.title ?? 'Credits'}</div>
      <div className="flex gap-0.5">
        {accounts.map((account) => (
          isZeroCap(account.credits) ? (
            <span
              key={account.key}
              data-testid={`credits-zero-cap-${account.key}`}
              className="flex h-3.5 flex-1 items-center justify-center rounded-sm border border-dashed border-border text-[10px] text-muted-foreground"
            >
              $0 cap
            </span>
          ) : (
            <span key={account.key} className="relative h-3.5 flex-1 overflow-hidden rounded-sm bg-muted">
              <i className="absolute inset-y-0 left-0 bg-muted-foreground" style={{ width: `${Math.min(100, account.credits?.percent ?? 0)}%` }} />
            </span>
          )
        ))}
      </div>
      <div className="mt-1 flex flex-col gap-0.5 text-[11px] text-muted-foreground">
        {accounts.map((account) => (
          <span key={account.key}>{account.label} · <span className="font-mono-ui">{isZeroCap(account.credits) ? '$0 cap' : creditsText(account.credits!)}</span></span>
        ))}
      </div>
    </div>
  );
}

function ProviderSection({ provider, nowMs }: { provider: PlanUsageProvider; nowMs: number }) {
  const [prefs] = usePlanUsagePrefs();
  const readable = provider.accounts.filter((account) => account.status !== 'not_configured' && account.windows.length > 0);
  const pools = poolWindows(provider.id, readable, nowMs);
  const updated = minutesSince(activeAccount(provider)?.checkedAt ?? null, nowMs);
  const stale = provider.accounts.some((account) => account.stale);
  return (
    <section id={`u-lsec-${provider.id}`} className="flex flex-col gap-2" data-testid={`limits-section-${provider.id}`}>
      <div className="flex items-center gap-2 text-sm">
        <PlanUsageLogo providerId={provider.id} name={provider.name} size={14} />
        <span className="font-medium">{provider.name}</span>
        <span className="text-muted-foreground">
          {provider.planLong ?? ''}{readable.length > 1 ? ` · ${readable.length} accounts` : ''}
        </span>
        <span className="ml-auto flex items-center gap-1 text-xs text-muted-foreground">
          {stale && <><TriangleAlert className="h-3 w-3" aria-hidden />Refresh failed · </>}
          {updated !== null && <>Updated <span className="font-mono-ui">{updated}m</span> ago</>}
        </span>
      </div>
      <div className="grid grid-cols-1 gap-3 @[768px]/usage:grid-cols-2 @[1024px]/usage:grid-cols-3">
        {pools.map((pool) => <LimitCard key={pool.key} provider={provider} pool={pool} unit={prefs.unit} nowMs={nowMs} />)}
        {provider.accounts.some((account) => account.credits?.enabled) && <CreditsCard provider={provider} />}
      </div>
    </section>
  );
}

export function LimitsView({ hiddenProviders }: { hiddenProviders: readonly string[] }) {
  const snapshot = useDashboardStore(selectPlanUsage);
  const nowMs = useNow();
  const [prefs] = usePlanUsagePrefs();
  useEffect(() => {
    refreshOnOpen();
  }, []);

  const providers = (snapshot?.providers ?? []).filter((provider) => !hiddenProviders.includes(provider.id));
  const status = (provider: PlanUsageProvider) => activeAccount(provider)?.status ?? 'not_configured';
  const readable = providers.filter((provider) => status(provider) !== 'not_configured' && status(provider) !== 'error');
  const notices = providers.filter((provider) => status(provider) === 'not_configured' || status(provider) === 'error');

  return (
    <div className="flex flex-col gap-6" data-testid="usage-limits-view">
      {notices.length > 0 && (
        <div className="flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-sm" role="status">
          <TriangleAlert className="h-3.5 w-3.5 text-warning" aria-hidden />
          <span>
            {notices.map((provider) => (status(provider) === 'not_configured'
              ? `${provider.name}: not set up, nothing to read.`
              : `${provider.name}: ${activeAccount(provider)?.error ?? 'could not read usage'}.`)).join(' ')}
          </span>
          <button type="button" className="ml-auto text-xs text-muted-foreground hover:text-foreground" onClick={() => openSettingsSection('usage')}>
            Usage settings
          </button>
        </div>
      )}
      {snapshot === null && <div className="text-sm text-muted-foreground">Reading plan limits…</div>}
      {readable.map((provider) => <ProviderSection key={provider.id} provider={provider} nowMs={nowMs} />)}
      <div className="text-xs text-muted-foreground">
        Limits have no period. Bars show {unitWord(prefs.unit)} %; the gap is even pace; hatching on a pooled bar is what the next reset gives back. Hover a segment for its account.
      </div>
    </div>
  );
}
