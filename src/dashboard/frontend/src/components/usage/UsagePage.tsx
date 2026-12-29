/**
 * The Usage page (PAN-6056 FR-12): `/usage`, one place for plan limits, API-
 * price cost and processed tokens. The header (mockup `usage.js` header)
 * holds the machine menu, the provider menu, the period segment (hidden in
 * Limits: limits have no period), the metric segment and a refresh button.
 * Filters live in the URL (`useUsageUrlState`). Limits reads the read-model
 * plan-usage snapshot; Cost and Tokens read `GET /api/usage/spend`, loaded on
 * open, on a filter change and on Refresh, never polled.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, DollarSign, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { registerShortcut } from '../../lib/shortcuts/registry';
import { selectPlanUsage, useDashboardStore } from '../../lib/store';
import { requestPlanUsageRefresh } from '../plan-usage/planUsageShared';
import { ViewToggle } from '../shared/ViewToggle';
import { providerName } from './format';
import { LimitsView } from './limits/LimitsView';
import { PricesDialog } from './spend/PricesDialog';
import { SpendView } from './spend/SpendView';
import { COSTS_SUMMARY_QUERY_KEY, USAGE_SPEND_QUERY_KEY, useUsageSpend } from './useUsageSpend';
import { useUsageUrlState } from './useUsageUrlState';
import type { UsageMetric, UsagePeriod } from './usageTypes';

const PERIOD_OPTIONS: Array<{ id: UsagePeriod; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: '24h', label: 'Past 24h' },
  { id: '7d', label: '7 days' },
  { id: '30d', label: '30 days' },
  { id: '90d', label: '90 days' },
];

const METRIC_OPTIONS: Array<{ id: UsageMetric; label: string }> = [
  { id: 'limits', label: 'Limits' },
  { id: 'cost', label: 'Cost' },
  { id: 'tokens', label: 'Tokens' },
];

interface FleetMachine { environmentId: string; label: string; thisMachine: boolean; state: string }

async function fetchFleetMachines(): Promise<FleetMachine[]> {
  const res = await fetch('/api/fleet/machines');
  if (!res.ok) return [];
  return res.json() as Promise<FleetMachine[]>;
}

function HeaderMenu({ label, children, testId }: { label: string; children: ReactNode; testId: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  return (
    // A narrow page opens the menu under the title group, where it fits; from 640 px, under its button.
    <span ref={ref} className="static inline-flex @[640px]/usage:relative">
      <button
        type="button"
        data-testid={testId}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-sm text-foreground hover:bg-accent"
      >
        {label}
        <ChevronDown className="h-3 w-3 text-muted-foreground" />
      </button>
      {open && (
        <div role="menu" className="absolute left-0 top-full z-30 mt-1 min-w-56 rounded-md border border-border bg-popover p-1 text-sm shadow-md">
          {children}
        </div>
      )}
    </span>
  );
}

function MenuCheckbox({ checked, onChange, disabled = false, title, children }: {
  checked: boolean;
  onChange?: () => void;
  disabled?: boolean;
  title?: string;
  children: ReactNode;
}) {
  return (
    <label className={`list-row flex items-center gap-2 rounded-sm px-2 py-1 ${disabled ? 'cursor-default text-muted-foreground' : 'cursor-pointer'}`} title={title}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={onChange ?? (() => undefined)} />
      {children}
    </label>
  );
}

const METRIC_KEYS: ReadonlyArray<{ id: string; key: string; metric: UsageMetric; label: string }> = [
  { id: 'usage.metric-cost', key: 'C', metric: 'cost', label: 'Usage: show cost' },
  { id: 'usage.metric-tokens', key: 'T', metric: 'tokens', label: 'Usage: show tokens' },
  { id: 'usage.metric-limits', key: 'L', metric: 'limits', label: 'Usage: show limits' },
];

export function UsagePage() {
  const state = useUsageUrlState();
  const { metric, period, hiddenProviders, machines, update } = state;

  // C / T / L switch the metric while the page is open (not while typing; no modifier letters).
  useEffect(() => {
    const unregister = METRIC_KEYS.map((entry) => registerShortcut({
      id: entry.id,
      keys: { mac: entry.key, other: entry.key },
      scope: 'not-editing',
      label: entry.label,
      group: 'Navigation',
      run: () => update({ metric: entry.metric }),
    }));
    return () => unregister.forEach((off) => off());
  }, [update]);
  const queryClient = useQueryClient();
  const snapshot = useDashboardStore(selectPlanUsage);
  /** null: closed; otherwise the model to focus, if any. */
  const [prices, setPrices] = useState<{ focus: string | null } | null>(null);
  const openPrices = (model?: string) => setPrices({ focus: model ?? null });
  const isSpend = metric !== 'limits';

  const fleet = useQuery({ queryKey: ['fleet-machines'], queryFn: fetchFleetMachines, staleTime: 60_000 });
  const linked = (fleet.data ?? []).filter((machine) => !machine.thisMachine);

  // The unfiltered answer lists every provider seen; a filtered request names the visible ones.
  const all = useUsageSpend(period, [], machines, isSpend);
  const seen = all.data?.providers ?? [];
  const visible = seen.filter((id) => !hiddenProviders.includes(id));
  const filtering = isSpend && seen.length > 0 && visible.length < seen.length;
  const filtered = useUsageSpend(period, visible, machines, filtering);
  const spend = filtering ? filtered : all;

  const menuProviders = isSpend ? seen : (snapshot?.providers ?? []).map((provider) => provider.id);
  const shownCount = menuProviders.filter((id) => !hiddenProviders.includes(id)).length;
  const providerLabel = shownCount === menuProviders.length ? 'All providers' : `${shownCount} of ${menuProviders.length} providers`;
  const toggleProvider = (id: string) => update({
    hiddenProviders: hiddenProviders.includes(id) ? hiddenProviders.filter((hidden) => hidden !== id) : [...hiddenProviders, id],
  });

  const peerIds = machines.filter((id) => id !== 'self');
  const machineLabel = peerIds.length === 0 ? 'This machine' : peerIds.length === linked.length ? 'All machines' : `${peerIds.length + 1} machines`;
  const toggleMachine = (id: string) => update({
    machines: machines.includes(id) ? machines.filter((machine) => machine !== id) : [...machines, id],
  });

  const refresh = () => {
    if (isSpend) {
      void queryClient.invalidateQueries({ queryKey: [USAGE_SPEND_QUERY_KEY] });
      void queryClient.invalidateQueries({ queryKey: [COSTS_SUMMARY_QUERY_KEY] }); // the notices about past costs
    } else {
      requestPlanUsageRefresh();
    }
  };

  return (
    <div className="@container/usage w-full">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-5 @[640px]/usage:px-6" data-testid="usage-page">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="relative flex flex-wrap items-center gap-1.5">
            <h1 className="display-lg">Usage</h1>
            <ChevronRight className="h-4 w-4 text-muted-foreground" />
            <HeaderMenu label={machineLabel} testId="usage-machine-menu">
              <MenuCheckbox checked disabled title="This machine is always included">This machine</MenuCheckbox>
              {linked.map((machine) => (
                <MenuCheckbox key={machine.environmentId} checked={machines.includes(machine.environmentId)} onChange={() => toggleMachine(machine.environmentId)}>
                  <span className="flex-1">{machine.label}</span>
                  <span className="text-xs text-muted-foreground">{machine.state === 'online' ? 'Ready' : 'Offline'}</span>
                </MenuCheckbox>
              ))}
              {linked.length > 0 && <div className="px-2 py-1 text-xs text-muted-foreground">Totals are partial while selected machines scan.</div>}
              <div className="my-1 border-t border-border" />
              <button type="button" role="menuitem" className="list-row flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left" onClick={() => openPrices()}>
                <DollarSign className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                Model prices
              </button>
            </HeaderMenu>
            <ChevronRight className="h-4 w-4 text-muted-foreground" />
            <HeaderMenu label={providerLabel} testId="usage-provider-menu">
              {menuProviders.map((id) => (
                <MenuCheckbox key={id} checked={!hiddenProviders.includes(id)} onChange={() => toggleProvider(id)}>
                  {providerName(id)}
                </MenuCheckbox>
              ))}
              {menuProviders.length === 0 && <div className="px-2 py-1 text-xs text-muted-foreground">No providers yet</div>}
            </HeaderMenu>
          </div>
          {/* The five periods fit a 360 px page only with narrower buttons. */}
          <div className="flex flex-wrap items-center gap-2 [&_[role=tab]]:px-2 @[480px]/usage:[&_[role=tab]]:px-3">
            {isSpend && (
              <ViewToggle ariaLabel="Period" options={PERIOD_OPTIONS} value={period} onChange={(next) => update({ period: next })} />
            )}
            <ViewToggle ariaLabel="Metric" options={METRIC_OPTIONS} value={metric} onChange={(next) => update({ metric: next })} />
            <button
              type="button"
              onClick={refresh}
              title={isSpend ? 'Refresh usage' : 'Refresh limits'}
              aria-label={isSpend ? 'Refresh usage' : 'Refresh limits'}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${spend.isFetching ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>
        {isSpend ? (
          <SpendView
            metric={metric}
            state={state}
            data={spend.data}
            isLoading={spend.isLoading}
            error={spend.error instanceof Error ? spend.error : null}
            onOpenPrices={openPrices}
          />
        ) : (
          <LimitsView hiddenProviders={hiddenProviders} />
        )}
        {prices && (
          <PricesDialog models={spend.data?.breakdowns.model ?? []} focusModel={prices.focus} onClose={() => setPrices(null)} />
        )}
      </div>
    </div>
  );
}
