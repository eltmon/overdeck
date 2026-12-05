/**
 * PAN-6057 WI-28: the `/usage-limits` composer command's inline banner — the
 * conversation's plan-usage provider, its signed-in account (email redacted
 * until clicked), its plan, one row per window, Open usage (the widget's
 * drill-in, D-14) and Manage usage. Mockup state c-slash. Dismissible.
 */
import { useCallback, useState, type ReactNode } from 'react';
import { ExternalLink, Gauge, X } from 'lucide-react';
import { toast } from 'sonner';
import { planUsageProviderForModel, type PlanUsageProvider } from '@overdeck/contracts';
import { selectPlanUsage, useDashboardStore } from '../../lib/store';
import { ProviderLimitRows, openPlanUsage } from '../plan-usage/ProviderLimitRows';
import { activeAccount, redactEmail } from '../plan-usage/usageFormat';
import { useNow } from '../plan-usage/useNow';
import { usePlanUsagePrefs } from '../plan-usage/usePlanUsagePrefs';

export const USAGE_LIMITS_COMMAND = /^\/usage-limits\s*$/i;
export const USAGE_LIMITS_UNAVAILABLE = 'Usage limits are unavailable for this provider';

export function UsageLimitsBanner({ provider, onDismiss }: { provider: PlanUsageProvider; onDismiss: () => void }) {
  const [prefs] = usePlanUsagePrefs();
  const nowMs = useNow();
  const [revealed, setRevealed] = useState(false);
  const account = activeAccount(provider);
  const email = account?.email ?? null;
  return (
    <div className="mb-2 rounded-lg border border-border bg-card px-3 py-2 text-[13px]" role="region" aria-label="Usage limits" data-testid="usage-limits-banner">
      <div className="flex items-start gap-2">
        <Gauge size={14} className="mt-0.5 flex-none text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="font-medium">
            Usage limits <span className="ml-1 rounded border border-border px-1 font-mono-ui text-[11px] font-normal">/usage-limits</span>
          </div>
          <div className="text-muted-foreground">
            {provider.name}
            {email && (
              <> · <button type="button" className="underline-offset-2 hover:underline" onClick={() => setRevealed(true)}>{revealed ? email : redactEmail(email)}</button></>
            )}
            {(provider.planLong ?? provider.plan) && <> · {provider.planLong ?? provider.plan}</>}
          </div>
        </div>
        <button type="button" aria-label="Dismiss usage limits" className="rounded p-1 text-muted-foreground hover:bg-accent" onClick={onDismiss}>
          <X size={14} />
        </button>
      </div>
      <div className="mt-1">
        <ProviderLimitRows provider={provider} unit={prefs.unit} nowMs={nowMs} />
      </div>
      <div className="mt-1 flex items-center gap-2 px-1.5 text-[12px]">
        <button type="button" className="underline underline-offset-2" onClick={() => openPlanUsage(provider.id)}>Open usage</button>
        {provider.manageUsageUrl && (
          <>
            <span className="text-muted-foreground">·</span>
            <a className="inline-flex items-center gap-1 underline underline-offset-2" href={provider.manageUsageUrl} target="_blank" rel="noreferrer">
              Manage usage <ExternalLink size={11} />
            </a>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * The composer's handle on the banner: `show()` opens it for the
 * conversation's provider (false, with a toast, when there is no plan-usage
 * data for it) and `node` is what to render.
 */
export function useUsageLimitsBanner(model: string | null, harness: string | null): { show: () => boolean; node: ReactNode } {
  const snapshot = useDashboardStore(selectPlanUsage);
  const [providerId, setProviderId] = useState<string | null>(null);
  const show = useCallback(() => {
    const id = planUsageProviderForModel(model, harness);
    const provider = id ? snapshot?.providers.find((entry) => entry.id === id) : undefined;
    const account = provider ? activeAccount(provider) : null;
    if (!provider || !account || account.status === 'not_configured') {
      toast(USAGE_LIMITS_UNAVAILABLE);
      return false;
    }
    setProviderId(provider.id);
    return true;
  }, [model, harness, snapshot]);
  const provider = providerId ? snapshot?.providers.find((entry) => entry.id === providerId) ?? null : null;
  return { show, node: provider ? <UsageLimitsBanner provider={provider} onDismiss={() => setProviderId(null)} /> : null };
}
