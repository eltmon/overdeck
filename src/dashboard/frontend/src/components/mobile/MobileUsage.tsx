/**
 * MobileUsage — the phone's Usage tab at `/m?tab=usage` (PAN-6058 FR-10).
 *
 * The tightest limit first (`tightestLimit`, the same rule the desktop tray
 * and `GET /api/plan-usage/tightest` use), then each provider's windows,
 * banked reset credits and accounts. Switching accounts and using reset
 * credits are not built here yet: those routes need the admin scope, which
 * keeps agents out and which a phone token does not have either.
 */
import { tightestLimit } from '@overdeck/contracts';

import { selectPlanUsage, useDashboardStore } from '../../lib/store';
import { AccountsSection } from '../plan-usage/AccountsSection';
import { WindowBlock } from '../plan-usage/ProviderUsageDetail';
import { ResetCreditsBlock } from '../plan-usage/ResetCreditsBlock';
import { activeAccount, formatClock, formatDuration, minutesToReset, shownPercent, unitWord } from '../plan-usage/usageFormat';
import { useNow } from '../plan-usage/useNow';
import { usePlanUsagePrefs } from '../plan-usage/usePlanUsagePrefs';
import { MobileEmptyState } from './brand';

export function MobileUsage() {
  const snapshot = useDashboardStore(selectPlanUsage);
  const [prefs] = usePlanUsagePrefs();
  const nowMs = useNow();
  if (snapshot === null) return <MobileEmptyState title="Loading usage…" />;
  const unit = prefs.unit;
  const tightest = tightestLimit(snapshot);
  const toReset = tightest ? minutesToReset(tightest.resetsAt, nowMs) : null;

  return (
    <div className="flex flex-col gap-4 px-4 py-4" data-component="mobile-usage">
      <section className="rounded-lg border border-border bg-card px-4 py-3" data-testid="mobile-usage-tightest">
        {tightest ? (
          <>
            <div className="text-xs text-muted-foreground">{tightest.providerName} · {tightest.windowLabel}</div>
            <div className="font-mono-ui text-3xl">
              {shownPercent(tightest.usedPercent, unit)}%<span className="ml-1.5 text-sm text-muted-foreground">{unitWord(unit)}</span>
            </div>
            {toReset !== null && (
              <div className="text-xs text-muted-foreground">
                resets in <span className="font-mono-ui">{formatDuration(toReset)}</span> · {formatClock(tightest.resetsAt, nowMs)}
              </div>
            )}
          </>
        ) : (
          <div className="text-sm text-muted-foreground">No limits reported yet.</div>
        )}
      </section>
      {snapshot.providers.map((provider) => {
        const account = activeAccount(provider);
        return (
          <section key={provider.id} className="rounded-lg border border-border bg-card py-2" data-testid={`mobile-usage-provider-${provider.id}`}>
            <h2 className="px-4 pb-1 text-sm font-medium">
              {provider.name}
              {provider.planLong && <span className="font-normal text-muted-foreground"> · {provider.planLong}</span>}
            </h2>
            {account && account.windows.length > 0 && (
              <div className="px-4">
                {account.windows.map((window) => <WindowBlock key={window.id} window={window} unit={unit} nowMs={nowMs} />)}
              </div>
            )}
            {account && <ResetCreditsBlock provider={provider} account={account} nowMs={nowMs} readOnly />}
            <AccountsSection provider={provider} unit={unit} readOnly />
          </section>
        );
      })}
      <p className="px-1 text-xs text-muted-foreground">Switch accounts and use reset credits from the dashboard on a computer.</p>
    </div>
  );
}
