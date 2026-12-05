/**
 * PlanUsagePopover — the Usage popover opened from the plan-usage widget
 * (PAN-6054 FR-7, WI-15). Portaled to <body>, fixed beside the widget (or at
 * the bottom-left corner in the narrow-window drawer). Rows are sorted
 * tightest first; a row opens the provider drill-in. Closes on an outside
 * click, Escape (focus back to the widget) and a route change.
 *
 * PAN-6055: every provider is listed, including those the widget hides
 * (D-17). A provider waiting for usage access has an Allow button that sends
 * `PUT /api/plan-usage/access/<id>`; the answer arrives on the read model.
 * A prepaid account's row shows its balances.
 * PAN-6058 (FR-9): with a linked machine, a selector in the header shows
 * another machine's snapshot read-only (`GET /api/plan-usage/machines`,
 * fetched only when picked, never polled). The widget itself always shows
 * this machine.
 */
import type { PlanUsageAccount, PlanUsageProvider, PlanUsageSnapshot } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, Gauge, RefreshCw, TrendingDown, TrendingUp, TriangleAlert } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';

import { openSettingsSection } from '../../lib/settingsSection';
import { loadMachines, MACHINES_QUERY_KEY } from '../Settings/anywhere/machinesApi';
import { loadMachineUsage } from './planUsageActions';
import { anyFetching, MiniBar, minutesSince, PlanUsageLogo, PopoverFooter, requestPlanUsageRefresh, UnitToggle } from './planUsageShared';
import { ProviderUsageDetail } from './ProviderUsageDetail';
import {
  activeAccount,
  balanceText,
  formatClock,
  formatDuration,
  headline,
  health,
  minutesToReset,
  pace,
  shownPercent,
  soonestReset,
  sortProvidersByTightest,
  unitWord,
  USAGE_CRIT_PERCENT,
  type PaceKey,
  type UsageUnit,
} from './usageFormat';
import { usePlanUsagePrefs } from './usePlanUsagePrefs';

export const PLAN_USAGE_POPOVER_ID = 'plan-usage-popover';

export interface PlanUsagePopoverProps {
  snapshot: PlanUsageSnapshot;
  nowMs: number;
  /** The widget (or rail) the popover sits beside. */
  anchorRef: RefObject<HTMLElement | null>;
  /** The left column is the narrow-window drawer. */
  drawer: boolean;
  onClose: (restoreFocus: boolean) => void;
  /** PAN-6057 D-14: open on this provider's drill-in (the composer readout's "Open usage"). */
  initialProvider?: string | null;
}

const PACE_ICON: Record<PaceKey, typeof Gauge> = { ahead: TrendingUp, on: Gauge, under: TrendingDown };


const USAGE_ACCESS_OFF = 'Usage access is off';
const USAGE_ACCESS_ASK = "Allow usage access to show this agent's limits.";

function rowStatus(account: PlanUsageAccount | null): 'status' | 'loading' | 'data' | 'balance' {
  if (!account || account.status === 'not_configured' || account.status === 'needs_consent' || account.status === 'unavailable') return 'status';
  if (account.windows.length > 0) return 'data';
  if (account.status === 'fetching') return 'loading';
  return (account.balances?.length ?? 0) > 0 ? 'balance' : 'status';
}

/**
 * Allow one provider's usage access. On success the change arrives on the
 * read model; otherwise resolves with the reason (the route is admin-only, so
 * a viewer token gets a refusal).
 */
async function allowUsageAccess(providerId: string): Promise<string | null> {
  const response = await fetch(`/api/plan-usage/access/${encodeURIComponent(providerId)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ access: 'allowed' }),
  }).catch(() => null);
  if (!response) return 'Could not reach the dashboard';
  if (response.ok) return null;
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  return body?.error ?? `Could not allow usage access (HTTP ${response.status})`;
}

function Tile({ provider }: { provider: PlanUsageProvider }) {
  return (
    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-border bg-background">
      <PlanUsageLogo providerId={provider.id} name={provider.name} size={14} />
    </span>
  );
}

function NameLine({ provider }: { provider: PlanUsageProvider }) {
  return (
    <span className="min-w-0 flex-1 truncate">
      {provider.name}
      {provider.plan && <span className="text-muted-foreground"> · {provider.plan}</span>}
      {provider.accounts.length > 1 && <span className="text-muted-foreground"> · {provider.accounts.length} accounts</span>}
    </span>
  );
}

type StatusAction = { label: string; section: string } | { label: 'Allow'; allow: true };

function statusAction(provider: PlanUsageProvider, account: PlanUsageAccount | null): StatusAction {
  if (account?.status === 'needs_consent') return { label: 'Allow', allow: true };
  if (account?.status === 'not_configured' && account.error === USAGE_ACCESS_OFF) return { label: 'Usage settings', section: 'usage-access' };
  if (!account || account.status === 'not_configured') {
    // Claude and Codex are set up in Settings → Providers; the S2 providers' keys live in Settings → Usage.
    return { label: 'Set up', section: provider.id === 'claude' || provider.id === 'codex' ? 'providers' : 'usage' };
  }
  if (account.status === 'error') return { label: 'Sign in help', section: 'providers' };
  return { label: 'Usage settings', section: 'usage' };
}

/** `readOnly`: another machine's row (PAN-6058); its Allow or Set up would act on this machine, so it has no button. */
function StatusRow({ provider, account, readOnly = false }: { provider: PlanUsageProvider; account: PlanUsageAccount | null; readOnly?: boolean }) {
  const [allowing, setAllowing] = useState(false);
  const [allowError, setAllowError] = useState<string | null>(null);
  const message = allowError ?? (account?.status === 'needs_consent'
    ? USAGE_ACCESS_ASK
    : !account
      ? 'Not set up'
      : account.error ?? (account.status === 'not_configured' ? 'Not set up' : 'No usage reported'));
  const action = statusAction(provider, account);
  const onAction = () => {
    if ('allow' in action) {
      setAllowing(true);
      setAllowError(null);
      void allowUsageAccess(provider.id).then((error) => {
        setAllowing(false);
        setAllowError(error);
      });
      return;
    }
    openSettingsSection(action.section);
  };
  return (
    <div className="flex w-full items-center gap-2 rounded-md px-2 py-[7px] text-[13px]" data-testid={`plan-usage-pop-row-${provider.id}`}>
      <Tile provider={provider} />
      <span className="shrink-0">{provider.name}</span>
      <span className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-2 text-[11.5px]">
        <span className="min-w-0 truncate text-muted-foreground" title={message} role={allowError ? 'alert' : undefined}>
          {(account?.status === 'error' || allowError) && <TriangleAlert className="mr-1 inline h-[11px] w-[11px]" aria-hidden />}
          {message}
        </span>
        {!readOnly && (
          <button type="button" className="shrink-0 rounded-md border border-border px-1.5 py-0.5 text-[11.5px] text-foreground" disabled={allowing} onClick={onAction}>
            {action.label}
          </button>
        )}
      </span>
    </div>
  );
}

/** A prepaid account: its balances instead of windows; opens the drill-in. */
function BalanceRow({ provider, account, onOpen }: { provider: PlanUsageProvider; account: PlanUsageAccount; onOpen: () => void }) {
  return (
    <button type="button" className="list-row flex w-full items-center gap-2 rounded-md px-2 py-[7px] text-left text-[13px]" onClick={onOpen} data-testid={`plan-usage-pop-row-${provider.id}`}>
      <Tile provider={provider} />
      <NameLine provider={provider} />
      <span className="ml-auto flex shrink-0 items-center gap-2 text-[11.5px]">
        <span className="font-mono-ui text-xs">{balanceText(account)}</span>
        <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
      </span>
    </button>
  );
}

function rightSummary(account: PlanUsageAccount, nowMs: number) {
  const out = account.windows.find((window) => health(window.usedPercent, window.limitReached) === 'exhausted');
  if (out) {
    return <span className="text-warning-foreground">Limit reached · back at {formatClock(out.resetsAt, nowMs) || 'reset'}</span>;
  }
  if (account.stale) {
    const age = minutesSince(account.lastGoodAt, nowMs);
    return (
      <span className="text-muted-foreground">
        <TriangleAlert className="mr-1 inline h-[11px] w-[11px]" aria-hidden />
        Refresh failed{age === null ? '' : ` · ${age}m old`}
      </span>
    );
  }
  return null;
}

function DataRow({ provider, account, unit, mode, nowMs, onOpen }: {
  provider: PlanUsageProvider; account: PlanUsageAccount; unit: UsageUnit; mode: 'compact' | 'detailed'; nowMs: number; onOpen: () => void;
}) {
  const top = headline(account)!;
  const summary = rightSummary(account, nowMs);
  if (mode === 'compact') {
    const flag = account.windows.find((window) => window.kind === 'scoped' && window.usedPercent >= USAGE_CRIT_PERCENT && window !== top);
    const lead = summary ?? (
      <span className="font-mono-ui text-muted-foreground">
        {flag ? `${flag.shortLabel} ${shownPercent(flag.usedPercent, unit)}%` : formatDuration(minutesToReset(top.resetsAt, nowMs))}
      </span>
    );
    return (
      <button type="button" className="list-row flex w-full items-center gap-2 rounded-md px-2 py-[7px] text-left text-[13px]" onClick={onOpen} data-testid={`plan-usage-pop-row-${provider.id}`}>
        <Tile provider={provider} />
        <NameLine provider={provider} />
        <span className="ml-auto flex shrink-0 items-center gap-2 text-[11.5px]">
          {lead}
          <MiniBar window={top} unit={unit} width={30} nowMs={nowMs} withTick={false} />
          <span className="min-w-8 text-right font-mono-ui text-xs">{shownPercent(top.usedPercent, unit)}%</span>
          <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
        </span>
      </button>
    );
  }
  const soon = soonestReset(account, nowMs);
  return (
    <button type="button" className="list-row flex w-full flex-col items-stretch gap-1 rounded-md px-2 py-[7px] text-left text-[13px]" onClick={onOpen} data-testid={`plan-usage-pop-row-${provider.id}`}>
      <span className="flex items-center gap-2">
        <Tile provider={provider} />
        <NameLine provider={provider} />
        <span className="ml-auto flex shrink-0 items-center gap-2 text-[11.5px]">
          {summary ?? <span className="text-muted-foreground">Resets in <span className="font-mono-ui">{formatDuration(soon)}</span></span>}
          <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
        </span>
      </span>
      <span className="flex flex-wrap gap-x-4 gap-y-1 pl-7">
        {account.windows.map((window) => {
          const windowPace = pace(window, nowMs);
          const Icon = windowPace ? PACE_ICON[windowPace.key] : null;
          const value = shownPercent(window.usedPercent, unit);
          return (
            <span key={window.id} className="inline-flex items-center gap-[5px] text-xs" title={`${window.label}: ${value}% ${unitWord(unit)}${windowPace ? ` · ${windowPace.word}` : ''}`}>
              <span className="min-w-3.5 text-[10px] text-muted-foreground">{window.shortLabel}</span>
              <MiniBar window={window} unit={unit} width={40} nowMs={nowMs} />
              <span className="min-w-[30px] text-right font-mono-ui">{value}%</span>
              {Icon && windowPace && (
                <span className="inline-flex text-muted-foreground" title={windowPace.tip} data-testid="plan-usage-pace">
                  <Icon className="h-[11px] w-[11px]" aria-hidden />
                </span>
              )}
            </span>
          );
        })}
      </span>
    </button>
  );
}


function position(anchor: HTMLElement | null, drawer: boolean): CSSProperties {
  if (drawer || !anchor) return { left: 8, bottom: 8 };
  const rect = anchor.getBoundingClientRect();
  return { left: rect.right + 8, bottom: Math.max(8, window.innerHeight - rect.bottom) };
}

export function PlanUsagePopover({ snapshot, nowMs, anchorRef, drawer, onClose, initialProvider = null }: PlanUsagePopoverProps) {
  const [prefs, setPrefs] = usePlanUsagePrefs();
  const [style, setStyle] = useState<CSSProperties>({ left: 8, bottom: 8 });
  const [drill, setDrill] = useState<string | null>(initialProvider);
  const popoverRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const place = () => setStyle(position(anchorRef.current, drawer));
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchorRef, drawer]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (document.querySelector('[role="alertdialog"]')) return;
      const target = event.target as Element | null;
      if (popoverRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      // A click inside another portaled dialog or a modal scrim leaves the popover open.
      if (target?.closest?.('[role="dialog"], [role="alertdialog"], [data-component="modal-scrim"]')) return;
      onClose(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose(true);
    };
    const onRoute = () => onClose(false);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('popstate', onRoute);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('popstate', onRoute);
    };
  }, [anchorRef, onClose]);

  const [machine, setMachine] = useState<string>('self');
  const machines = useQuery({ queryKey: MACHINES_QUERY_KEY, queryFn: loadMachines, staleTime: 15_000 });
  const links = (machines.data?.links ?? []).filter((link) => link.state !== 'revoked');
  const remote = machine !== 'self';
  const machineUsage = useQuery({ queryKey: ['plan-usage-machines'], queryFn: loadMachineUsage, enabled: remote, staleTime: 60_000 });
  const remoteRow = machineUsage.data?.ok ? machineUsage.data.body.machines.find((row) => row.environmentId === machine) ?? null : null;
  const remoteLabel = links.find((link) => link.environmentId === machine)?.label ?? 'that machine';
  /** Why a picked machine has no snapshot to show; null when it has one. */
  const remoteMessage = !remote
    ? null
    : machineUsage.isPending
      ? 'Loading usage…'
      : machineUsage.data && !machineUsage.data.ok
        ? machineUsage.data.error
        : !remoteRow
          ? 'Could not read this machine'
          : remoteRow.snapshot === null ? remoteRow.error ?? 'No usage reported' : null;
  const shown: PlanUsageSnapshot | null = remote ? remoteRow?.snapshot ?? null : snapshot;

  const unit = prefs.unit;
  const toggleUnit = () => setPrefs({ unit: unit === 'left' ? 'used' : 'left' });
  const spinning = anyFetching(snapshot);
  const drilled = drill === null || shown === null ? null : shown.providers.find((provider) => provider.id === drill) ?? null;
  const pickMachine = (value: string) => {
    setMachine(value);
    setDrill(null);
  };

  return createPortal(
    <div
      ref={popoverRef}
      id={PLAN_USAGE_POPOVER_ID}
      role="dialog"
      aria-label="Usage"
      className="fixed z-[200] flex max-h-[calc(100vh-16px)] w-[440px] max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-lg border border-border bg-popover text-sm shadow-lg"
      style={style}
    >
      {drilled ? (
        <ProviderUsageDetail provider={drilled} nowMs={nowMs} unit={unit} onToggleUnit={toggleUnit} onBack={() => setDrill(null)} readOnly={remote} />
      ) : (
        <>
          <div className="flex items-center gap-1.5 px-3 pb-1.5 pt-2.5">
            <span className="whitespace-nowrap text-[13px] font-medium">
              Usage<span className="font-normal text-muted-foreground"> · all agents</span>
            </span>
            {!remote && (
              <button
                type="button"
                className="list-row inline-flex rounded-md p-1 text-muted-foreground"
                title="Refresh usage data"
                aria-label="Refresh rate limits"
                disabled={spinning}
                onClick={requestPlanUsageRefresh}
              >
                <RefreshCw className={`h-3 w-3 ${spinning ? 'animate-spin' : ''}`} aria-hidden />
              </button>
            )}
            {links.length > 0 && (
              <select
                aria-label="Machine"
                className="ml-1 max-w-[140px] truncate rounded-md border border-border bg-background px-1 py-0.5 text-xs"
                value={machine}
                onChange={(event) => pickMachine(event.target.value)}
              >
                <option value="self">This machine</option>
                {links.map((link) => <option key={link.environmentId} value={link.environmentId}>{link.label}</option>)}
              </select>
            )}
            <UnitToggle unit={unit} onToggle={toggleUnit} />
          </div>
          {remote && (
            <div className="mx-3 mb-1.5 text-[11.5px] text-muted-foreground" data-testid="plan-usage-remote-note">
              Read only · {remoteLabel}. Open that machine's dashboard to switch accounts.
            </div>
          )}
          <div role="radiogroup" aria-label="Widget style" className="mx-3 mb-1.5 grid grid-cols-2 rounded-md border border-border p-0.5 text-xs">
            {(['detailed', 'compact'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={prefs.mode === mode}
                className={`rounded-md py-1 ${prefs.mode === mode ? 'bg-muted text-foreground' : 'text-muted-foreground'}`}
                title={mode === 'detailed' ? 'Full usage with bars, labels, and percentages' : 'Condensed usage: one summary per provider'}
                onClick={() => setPrefs({ mode })}
              >
                {mode === 'detailed' ? 'Detailed' : 'Compact'}
              </button>
            ))}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto border-t border-border px-1 py-0.5" data-testid="plan-usage-pop-rows">
            {remoteMessage !== null && (
              <div className="px-2 py-[7px] text-[12.5px] text-muted-foreground" data-testid="plan-usage-remote-message">{remoteMessage}</div>
            )}
            {sortProvidersByTightest(shown?.providers ?? []).map((provider) => {
              const account = activeAccount(provider);
              const kind = rowStatus(account);
              if (kind === 'status') return <StatusRow key={provider.id} provider={provider} account={account} readOnly={remote} />;
              if (kind === 'balance') return <BalanceRow key={provider.id} provider={provider} account={account!} onOpen={() => setDrill(provider.id)} />;
              if (kind === 'loading') {
                return (
                  <div key={provider.id} className="flex items-center gap-2 px-2 py-[7px] text-[13px]" data-testid={`plan-usage-pop-row-${provider.id}`}>
                    <Tile provider={provider} />
                    <NameLine provider={provider} />
                    <span className="ml-auto text-[11.5px] text-muted-foreground">Loading usage…</span>
                  </div>
                );
              }
              return (
                <DataRow key={provider.id} provider={provider} account={account!} unit={unit} mode={prefs.mode} nowMs={nowMs} onOpen={() => setDrill(provider.id)} />
              );
            })}
          </div>
          <PopoverFooter />
        </>
      )}
    </div>,
    document.body,
  );
}
