/**
 * PlanUsagePopover — the Usage popover opened from the plan-usage widget
 * (PAN-6054 FR-7, WI-15). Portaled to <body>, fixed beside the widget (or at
 * the bottom-left corner in the narrow-window drawer). Rows are sorted
 * tightest first; a row opens the provider drill-in. Closes on an outside
 * click, Escape (focus back to the widget) and a route change.
 */
import type { PlanUsageAccount, PlanUsageProvider, PlanUsageSnapshot, PlanUsageWindow } from '@overdeck/contracts';
import { ArrowUpDown, ChevronRight, Gauge, RefreshCw, TrendingDown, TrendingUp, TriangleAlert } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';

import { openSettingsSection } from '../../lib/settingsSection';
import { anyFetching, minutesSince, PlanUsageLogo, requestPlanUsageRefresh } from './planUsageShared';
import {
  activeAccount,
  formatClock,
  formatDuration,
  headline,
  health,
  minutesToReset,
  pace,
  paceTick,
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
}

const PACE_ICON: Record<PaceKey, typeof Gauge> = { ahead: TrendingUp, on: Gauge, under: TrendingDown };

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

function rowStatus(account: PlanUsageAccount | null): 'status' | 'loading' | 'data' {
  if (!account || account.status === 'not_configured') return 'status';
  if (account.windows.length > 0) return 'data';
  return account.status === 'fetching' ? 'loading' : 'status';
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

function StatusRow({ provider, account }: { provider: PlanUsageProvider; account: PlanUsageAccount | null }) {
  const notSetUp = !account || account.status === 'not_configured';
  const message = notSetUp ? 'Not set up' : account.error ?? 'No usage reported';
  const action = notSetUp
    ? { label: 'Set up', section: 'providers' }
    : account.status === 'error'
      ? { label: 'Sign in help', section: 'providers' }
      : { label: 'Usage settings', section: 'usage' };
  return (
    <div className="flex w-full items-center gap-2 rounded-md px-2 py-[7px] text-[13px]" data-testid={`plan-usage-pop-row-${provider.id}`}>
      <Tile provider={provider} />
      <span className="min-w-0 flex-1 truncate">{provider.name}</span>
      <span className="ml-auto flex shrink-0 items-center gap-2 text-[11.5px]">
        <span className="text-muted-foreground">
          {account?.status === 'error' && <TriangleAlert className="mr-1 inline h-[11px] w-[11px]" aria-hidden />}
          {message}
        </span>
        <button type="button" className="rounded-md border border-border px-1.5 py-0.5 text-[11.5px] text-foreground" onClick={() => openSettingsSection(action.section)}>
          {action.label}
        </button>
      </span>
    </div>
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

function position(anchor: HTMLElement | null, drawer: boolean): CSSProperties {
  if (drawer || !anchor) return { left: 8, bottom: 8 };
  const rect = anchor.getBoundingClientRect();
  return { left: rect.right + 8, bottom: Math.max(8, window.innerHeight - rect.bottom) };
}

export function PlanUsagePopover({ snapshot, nowMs, anchorRef, drawer, onClose }: PlanUsagePopoverProps) {
  const [prefs, setPrefs] = usePlanUsagePrefs();
  const [style, setStyle] = useState<CSSProperties>({ left: 8, bottom: 8 });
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

  const unit = prefs.unit;
  const toggleUnit = () => setPrefs({ unit: unit === 'left' ? 'used' : 'left' });
  const spinning = anyFetching(snapshot);

  return createPortal(
    <div
      ref={popoverRef}
      id={PLAN_USAGE_POPOVER_ID}
      role="dialog"
      aria-label="Usage"
      className="fixed z-[200] flex max-h-[calc(100vh-16px)] w-[440px] max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-lg border border-border bg-popover text-sm shadow-lg"
      style={style}
    >
      {/* PAN-6054 WI-16 renders the provider drill-in here in place of the rows. */}
      {(
        <>
          <div className="flex items-center gap-1.5 px-3 pb-1.5 pt-2.5">
            <span className="whitespace-nowrap text-[13px] font-medium">
              Usage<span className="font-normal text-muted-foreground"> · all agents</span>
            </span>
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
            <UnitToggle unit={unit} onToggle={toggleUnit} />
          </div>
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
            {sortProvidersByTightest(snapshot.providers).map((provider) => {
              const account = activeAccount(provider);
              const kind = rowStatus(account);
              if (kind === 'status') return <StatusRow key={provider.id} provider={provider} account={account} />;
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
                <DataRow key={provider.id} provider={provider} account={account!} unit={unit} mode={prefs.mode} nowMs={nowMs} onOpen={() => undefined} />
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

export function PopoverFooter({ settingsLink = true }: { settingsLink?: boolean }) {
  return (
    <div className="flex shrink-0 flex-col border-t border-border p-1">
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
