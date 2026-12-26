/**
 * PAN-6054: pieces the plan-usage widget, popover and drill-in share — the
 * provider logo, the visible-provider filter, the mini bar, the unit toggle,
 * the popover footer and the one client request the widget is allowed to make (NFR-6: no polling; refresh on mount and
 * on the refresh button).
 */
import type { PlanUsageProvider, PlanUsageSnapshot, PlanUsageWindow } from '@overdeck/contracts';
import { ArrowUpDown, ChevronRight, Gauge, TrendingDown, TrendingUp } from 'lucide-react';

import { openSettingsSection } from '../../lib/settingsSection';
import { navigateToUsage } from '../usage/navigateToUsage';
import { ProviderLogo } from '../shared/branding';
import { activeAccount, paceTick, shownPercent, type PaceKey, type UsageUnit } from './usageFormat';

const LOGO_PROVIDER: Record<string, string> = { claude: 'anthropic', codex: 'openai', muse: 'meta' };

/** The pace icon beside a window: ahead, on or under even pace (the popover, the drill-in and the Usage page). */
export const PACE_ICON: Record<PaceKey, typeof Gauge> = { ahead: TrendingUp, on: Gauge, under: TrendingDown };

export function PlanUsageLogo({ providerId, name, size = 12 }: { providerId: string; name: string; size?: 10 | 12 | 14 }) {
  const box = size === 10 ? 'h-2.5 w-2.5' : size === 14 ? 'h-3.5 w-3.5' : 'h-3 w-3';
  return <ProviderLogo provider={LOGO_PROVIDER[providerId] ?? providerId} label={name} className={`${box} shrink-0`} />;
}

/** Active-account states with no usage to show: listed in the popover only (PAN-6055 D-17). */
const POPOVER_ONLY = new Set(['not_configured', 'needs_consent', 'unavailable']);

/** Providers the sidebar shows: with usage to show, and not hidden by the viewer. */
export function visibleProviders(snapshot: PlanUsageSnapshot | null, hidden: readonly string[]): PlanUsageProvider[] {
  if (!snapshot) return [];
  return snapshot.providers.filter((provider) => {
    const active = activeAccount(provider);
    return active !== null && !POPOVER_ONLY.has(active.status) && !hidden.includes(provider.id);
  });
}

/** True while any account is being read. */
export function anyFetching(snapshot: PlanUsageSnapshot | null): boolean {
  return snapshot?.providers.some((provider) => provider.accounts.some((account) => account.status === 'fetching')) ?? false;
}

/** Every account's email from the admin-only `GET /api/plan-usage/emails`; null when it cannot be read. */
export async function fetchPlanUsageEmails(): Promise<Record<string, string | null> | null> {
  // No throw inside try/catch: the React Compiler cannot compile it.
  const res = await fetch('/api/plan-usage/emails').catch(() => null);
  const body = res?.ok
    ? ((await res.json().catch(() => null)) as { emails?: Record<string, string | null> } | null)
    : null;
  return body ? body.emails ?? {} : null;
}

/** Ask the server to refresh now. Fire-and-forget: the answer arrives on the read model. */
export function requestPlanUsageRefresh(): void {
  void fetch('/api/plan-usage/refresh', { method: 'POST' }).catch(() => undefined);
}

/** A page opened: ask only for what the server read more than 5 minutes ago, so several tabs do not each ask the providers (PAN-7177). */
export function requestPlanUsageOnOpen(): void {
  void fetch('/api/plan-usage/refresh?opened=1', { method: 'POST' }).catch(() => undefined);
}

/** Minutes since an ISO time, at least 0; null without one. */
export function minutesSince(iso: string | null, nowMs: number): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? null : Math.max(0, Math.floor((nowMs - at) / 60_000));
}

export function MiniBar({ window, unit, width, nowMs, withTick = true }: {
  window: PlanUsageWindow; unit: UsageUnit; width: number; nowMs: number; withTick?: boolean;
}) {
  const tick = withTick ? paceTick(window, unit, nowMs) : null;
  return (
    <span className="relative inline-block h-[5px] shrink-0 rounded-sm bg-muted" style={{ width }}>
      <i className="absolute inset-y-0 left-0 rounded-sm bg-muted-foreground" style={{ width: `${shownPercent(window.usedPercent, unit)}%` }} />
      {tick !== null && <b className="absolute -bottom-0.5 -top-0.5 -ml-px w-[1.5px] rounded-sm bg-foreground" style={{ left: `${tick}%` }} />}
    </span>
  );
}

export function UnitToggle({ unit, onToggle }: { unit: UsageUnit; onToggle: () => void }) {
  return (
    <button
      type="button"
      className="list-row ml-auto inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground"
      title="Show % used or % left"
      onClick={onToggle}
      data-testid="plan-usage-unit-toggle"
    >
      {unit === 'left' ? 'Left' : 'Used'}
      <ArrowUpDown className="h-[11px] w-[11px]" aria-hidden />
    </button>
  );
}

export function PopoverFooter({ settingsLink = true }: { settingsLink?: boolean }) {
  return (
    <div className="flex shrink-0 flex-col border-t border-border p-1">
      <button type="button" className="list-row flex items-center justify-between rounded-md px-2 py-1.5 text-left text-[12.5px]" onClick={() => navigateToUsage('metric=limits')} data-testid="plan-usage-open-usage">
        Usage details &amp; history <ChevronRight className="h-3.5 w-3.5" aria-hidden />
      </button>
      <button type="button" className="list-row flex items-center justify-between rounded-md px-2 py-1.5 text-left text-[12.5px]" onClick={() => openSettingsSection('providers')}>
        Manage accounts <ChevronRight className="h-3.5 w-3.5" aria-hidden />
      </button>
      {settingsLink && (
        <button type="button" className="list-row flex items-center justify-between rounded-md px-2 py-1.5 text-left text-[12.5px]" onClick={() => openSettingsSection('usage')}>
          Usage settings <ChevronRight className="h-3.5 w-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
}
