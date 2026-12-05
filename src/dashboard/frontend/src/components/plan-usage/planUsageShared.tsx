/**
 * PAN-6054: pieces the plan-usage widget, popover and drill-in share — the
 * provider logo, the visible-provider filter and the one client request the
 * widget is allowed to make (NFR-6: no polling; refresh on mount, on
 * tab-visible and on the refresh button).
 */
import type { PlanUsageProvider, PlanUsageSnapshot } from '@overdeck/contracts';

import { ProviderLogo } from '../shared/branding';
import { activeAccount } from './usageFormat';

const LOGO_PROVIDER: Record<string, string> = { claude: 'anthropic', codex: 'openai' };

export function PlanUsageLogo({ providerId, name, size = 12 }: { providerId: string; name: string; size?: 10 | 12 | 14 }) {
  const box = size === 10 ? 'h-2.5 w-2.5' : size === 14 ? 'h-3.5 w-3.5' : 'h-3 w-3';
  return <ProviderLogo provider={LOGO_PROVIDER[providerId] ?? providerId} label={name} className={`${box} shrink-0`} />;
}

/** Providers the sidebar shows: set up, and not hidden by the viewer. */
export function visibleProviders(snapshot: PlanUsageSnapshot | null, hidden: readonly string[]): PlanUsageProvider[] {
  if (!snapshot) return [];
  return snapshot.providers.filter((provider) => {
    const active = activeAccount(provider);
    return active !== null && active.status !== 'not_configured' && !hidden.includes(provider.id);
  });
}

/** True while any account is being read. */
export function anyFetching(snapshot: PlanUsageSnapshot | null): boolean {
  return snapshot?.providers.some((provider) => provider.accounts.some((account) => account.status === 'fetching')) ?? false;
}

/** Ask the server to refresh now. Fire-and-forget: the answer arrives on the read model. */
export function requestPlanUsageRefresh(): void {
  void fetch('/api/plan-usage/refresh', { method: 'POST' }).catch(() => undefined);
}

/** Minutes since an ISO time, at least 0; null without one. */
export function minutesSince(iso: string | null, nowMs: number): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? null : Math.max(0, Math.floor((nowMs - at) / 60_000));
}
