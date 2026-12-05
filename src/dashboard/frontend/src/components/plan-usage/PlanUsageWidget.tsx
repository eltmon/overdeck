/**
 * PlanUsageWidget — the lower-left plan-usage widget (PAN-6054 FR-6).
 *
 * Mounted in LeftColumn directly above the footer. Renders from the read
 * model only (`selectPlanUsage`); the one request it makes is
 * `POST /api/plan-usage/refresh` on mount and from the refresh button (NFR-6). Compact mode shows one chip per visible
 * provider with its headline window; detailed mode shows a bar and every
 * window. Chips that do not fit collapse into a "+N" tag, calm ones first.
 * Bars stay neutral here: health colour belongs to the drill-in.
 */
import type { PlanUsageAccount, PlanUsageProvider, PlanUsageWindow } from '@overdeck/contracts';
import { RefreshCw, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState, type RefObject } from 'react';

import { selectPlanUsage, useDashboardStore } from '../../lib/store';
import { anyFetching, minutesSince, PlanUsageLogo, requestPlanUsageRefresh, visibleProviders } from './planUsageShared';
import { PlanUsagePopover } from './PlanUsagePopover';
import {
  activeAccount,
  formatDuration,
  headline,
  health,
  minutesToReset,
  overageSuffix,
  shownPercent,
  unitWord,
  USAGE_WARN_PERCENT,
  type UsageUnit,
} from './usageFormat';
import { useNow } from './useNow';
import { usePlanUsagePrefs } from './usePlanUsagePrefs';
import { OPEN_PLAN_USAGE_EVENT } from './ProviderLimitRows';

export interface PlanUsageWidgetProps {
  /** The 48 px rail column. */
  collapsed: boolean;
  /** The left column is the narrow-window drawer (the popover then sits bottom-left). */
  drawer?: boolean;
}

interface ChipModel {
  provider: PlanUsageProvider;
  account: PlanUsageAccount;
  top: PlanUsageWindow | null;
  used: number;
  near: boolean;
  exhausted: boolean;
  /** Visible text, for width estimates and the "+N" title. */
  text: string;
  countdown: string;
}

function chipModel(provider: PlanUsageProvider, unit: UsageUnit, nowMs: number): ChipModel | null {
  const account = activeAccount(provider);
  if (!account) return null;
  const top = headline(account);
  const used = top?.usedPercent ?? 0;
  const exhausted = top !== null && health(used, top.limitReached) === 'exhausted';
  const near = top !== null && used >= USAGE_WARN_PERCENT;
  const value = top ? `${shownPercent(used, unit)}%${top.kind === 'scoped' ? ` ${top.shortLabel}` : ''}` : '';
  const countdown = near && top ? formatDuration(minutesToReset(top.resetsAt, nowMs)) : '';
  return { provider, account, top, used, near, exhausted, text: value + overageSuffix(account), countdown };
}

/**
 * Chip widths for the overflow fit: the rendered width when layout has
 * measured this exact chip content, else a rough estimate (test DOMs have
 * no layout, and a hidden chip cannot be measured until it was shown once).
 */
const CHIP_BASE = 10 + 12 + 4;
const CHAR = 7;
const GAP = 4;
const MORE_TAG = 32;

/** The measurement key: provider and whether countdowns are hidden. A content change resizes the chip and re-measures it. */
export function chipKey(chip: ChipModel, tight: boolean): string {
  return `${chip.provider.id}|${tight ? 't' : 'f'}`;
}

function chipWidth(chip: ChipModel, tight: boolean, measured: Readonly<Record<string, number>>): number {
  const known = measured[chipKey(chip, tight)];
  if (known !== undefined) return known;
  const stale = chip.account.stale ? 15 : 0;
  const countdown = !tight && chip.countdown ? 4 + (chip.countdown.length + 2) * 6.6 : 0;
  return CHIP_BASE + Math.max(3, chip.text.length) * CHAR + countdown + stale;
}

/** O12: which chips to hide so the row fits `width`. Calm chips go first, lowest used first. */
export function fitChips(
  chips: readonly ChipModel[],
  width: number | null,
  measured: Readonly<Record<string, number>> = {},
): { tight: boolean; hidden: Set<string> } {
  const hidden = new Set<string>();
  if (width === null || width <= 0) return { tight: false, hidden };
  const total = (tight: boolean, extra = 0) =>
    chips.filter((chip) => !hidden.has(chip.provider.id)).reduce((sum, chip) => sum + chipWidth(chip, tight, measured) + GAP, 0) + extra;
  if (total(false) <= width) return { tight: false, hidden };
  if (total(true) <= width) return { tight: true, hidden };
  const order = [...chips].sort((a, b) => Number(a.near) - Number(b.near) || a.used - b.used);
  for (const chip of order) {
    if (visibleCount(chips, hidden) <= 1) break;
    hidden.add(chip.provider.id);
    if (total(true, MORE_TAG) <= width) break;
  }
  return { tight: true, hidden };
}

function visibleCount(chips: readonly ChipModel[], hidden: Set<string>): number {
  return chips.filter((chip) => !hidden.has(chip.provider.id)).length;
}

function StaleIcon({ account, nowMs }: { account: PlanUsageAccount; nowMs: number }) {
  const ago = minutesSince(account.lastGoodAt, nowMs);
  return (
    <span className="inline-flex text-muted-foreground" title={`Stale: refresh failed${ago === null ? '' : ` ${ago}m ago`}`} data-testid="plan-usage-stale">
      <TriangleAlert className="h-[11px] w-[11px]" aria-hidden />
    </span>
  );
}

function Chip({ chip, unit, nowMs, hidden, tight }: { chip: ChipModel; unit: UsageUnit; nowMs: number; hidden: boolean; tight: boolean }) {
  const { provider, account, top } = chip;
  const base = 'inline-flex h-[22px] shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-[5px] text-xs';
  if (hidden) return null;
  if (!top && account.status === 'fetching') {
    return (
      <span className={base} title={`${provider.name}: loading usage…`} data-testid={`plan-usage-chip-${provider.id}`}>
        <PlanUsageLogo providerId={provider.id} name={provider.name} />
        <span className="font-mono-ui text-[11.5px] text-muted-foreground">···</span>
      </span>
    );
  }
  if (!top) {
    const message = `${provider.name}: ${account.error ?? 'no usage reported'}`;
    return (
      <span className={base} title={message} aria-label={message} data-testid={`plan-usage-chip-${provider.id}`}>
        <TriangleAlert className="h-3 w-3 text-muted-foreground" aria-hidden />
        <PlanUsageLogo providerId={provider.id} name={provider.name} />
      </span>
    );
  }
  const value = shownPercent(chip.used, unit);
  const tone = chip.exhausted ? 'text-warning-foreground' : 'text-foreground';
  const scoped = top.kind === 'scoped' ? ` ${top.shortLabel}` : '';
  const title = `${provider.name}${scoped} ${value}% ${unitWord(unit)}${chip.near && chip.countdown ? ` · resets in ${chip.countdown}` : ''}`;
  return (
    <span className={base} title={title} data-testid={`plan-usage-chip-${provider.id}`} data-chip-key={chipKey(chip, tight)}>
      <PlanUsageLogo providerId={provider.id} name={provider.name} />
      <span className={`font-mono-ui text-[11.5px] ${tone}`}>
        {value}
        <span className="text-[0.82em] opacity-70">%</span>
        {scoped}
        {overageSuffix(account)}
      </span>
      {chip.countdown && !tight && (
        <span className={`plan-usage-countdown font-mono-ui text-[11px] ${chip.exhausted ? 'text-warning-foreground' : 'text-muted-foreground'}`}>
          {chip.exhausted ? '' : '· '}
          {chip.countdown}
        </span>
      )}
      {account.stale && <StaleIcon account={account} nowMs={nowMs} />}
    </span>
  );
}

function windowText(window: PlanUsageWindow, nowMs: number): string {
  if (window.kind === 'scoped') return window.shortLabel;
  const toReset = minutesToReset(window.resetsAt, nowMs);
  return toReset === null ? window.shortLabel : formatDuration(toReset);
}

function DetailRow({ provider, unit, nowMs }: { provider: PlanUsageProvider; unit: UsageUnit; nowMs: number }) {
  const account = activeAccount(provider);
  if (!account) return null;
  const top = headline(account);
  return (
    <div className="px-1 py-[3px]" title={`${provider.name}${provider.plan ? ` · ${provider.plan}` : ''}`} data-testid={`plan-usage-row-${provider.id}`}>
      <div className="flex items-center gap-1.5 text-xs leading-4">
        <PlanUsageLogo providerId={provider.id} name={provider.name} />
        <span className="text-foreground">{provider.name}</span>
        {account.stale && <StaleIcon account={account} nowMs={nowMs} />}
        <span className="ml-auto h-1.5 w-12 shrink-0 overflow-hidden rounded-sm bg-muted">
          <i className="block h-full rounded-sm bg-muted-foreground" style={{ width: `${top ? shownPercent(top.usedPercent, unit) : 0}%` }} />
        </span>
      </div>
      <div className="truncate pl-[18px] font-mono-ui text-[11px] leading-4 text-foreground">
        {!top && account.status === 'fetching' && <span className="text-muted-foreground">···</span>}
        {!top && account.status !== 'fetching' && (
          <span className="text-muted-foreground">{account.error ?? 'no usage reported'}</span>
        )}
        {account.windows.map((window, index) => (
          <span key={window.id}>
            {index > 0 && <span className="mx-1 text-muted-foreground">·</span>}
            <span className={health(window.usedPercent, window.limitReached) === 'exhausted' ? 'text-warning-foreground' : ''}>
              {shownPercent(window.usedPercent, unit)}%<span className="text-muted-foreground"> {windowText(window, nowMs)}</span>
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}

const RING_C = 2 * Math.PI * 9;

/** WI-14: one ring per visible provider in the 48 px rail. */
function RailRing({ provider, unit, nowMs, open, onToggle }: {
  provider: PlanUsageProvider; unit: UsageUnit; nowMs: number; open: boolean; onToggle: () => void;
}) {
  const account = activeAccount(provider);
  const top = headline(account);
  const button = 'list-row relative inline-flex h-[30px] w-8 items-center justify-center rounded-md';
  const logo = (
    <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2">
      <PlanUsageLogo providerId={provider.id} name={provider.name} size={10} />
    </span>
  );
  if (!account || !top) {
    const tip = account?.status === 'fetching' ? `${provider.name}: loading usage…` : `${provider.name}: ${account?.error ?? 'no usage reported'}`;
    return (
      <button type="button" className={button} title={tip} aria-label={tip} aria-expanded={open} onClick={onToggle} data-testid={`plan-usage-ring-${provider.id}`}>
        <svg className="h-6 w-6" viewBox="0 0 24 24" aria-hidden>
          <circle cx="12" cy="12" r="9" fill="none" strokeWidth="2.5" strokeDasharray="2 2" className="stroke-muted" data-ring="dashed" />
        </svg>
        {logo}
        {account?.status === 'error' && (
          <span className="absolute right-px top-px h-[11px] w-[11px] rounded-sm border border-border bg-card text-center text-[8px] font-medium leading-[9px] text-muted-foreground">!</span>
        )}
      </button>
    );
  }
  const value = shownPercent(top.usedPercent, unit);
  const exhausted = health(top.usedPercent, top.limitReached) === 'exhausted';
  const toReset = minutesToReset(top.resetsAt, nowMs);
  const tip = `${provider.name} · ${value}% ${unitWord(unit)} · ${top.label}${toReset === null ? '' : ` resets in ${formatDuration(toReset)}`}`;
  return (
    <button type="button" className={button} title={tip} aria-label={tip} aria-expanded={open} onClick={onToggle} data-testid={`plan-usage-ring-${provider.id}`}>
      <svg className="h-6 w-6" viewBox="0 0 24 24" aria-hidden>
        <circle cx="12" cy="12" r="9" fill="none" strokeWidth="2.5" className="stroke-muted" />
        <circle
          cx="12" cy="12" r="9" fill="none" strokeWidth="2.5" strokeLinecap="round"
          strokeDasharray={`${(RING_C * value) / 100} ${RING_C}`}
          transform="rotate(-90 12 12)"
          className={exhausted ? 'stroke-warning-foreground' : 'stroke-muted-foreground'}
        />
      </svg>
      {logo}
    </button>
  );
}

/**
 * Refresh once on mount. The server caps it (a source read in the last 60 s
 * or inside a Retry-After wait is not read again); tab focus does not refresh.
 */
function useRefreshOnMount(): void {
  useEffect(() => {
    requestPlanUsageRefresh();
  }, []);
}

interface RowLayout {
  /** The chip row's content width; null before the first observation. */
  width: number | null;
  /** Rendered chip widths by chipKey. */
  chips: Readonly<Record<string, number>>;
}

/**
 * The chip row's width and each chip's rendered width, from one
 * ResizeObserver watching the row and every chip (state is set only from the
 * observer callback). Observing an element twice is a no-op, so every render
 * simply observes whatever row and chips are on screen.
 */
function useRowLayout(ref: RefObject<HTMLElement | null>): RowLayout {
  const [layout, setLayout] = useState<RowLayout>({ width: null, chips: {} });
  const observerRef = useRef<ResizeObserver | null>(null);
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      let width: number | null = null;
      const chips: Record<string, number> = {};
      for (const entry of entries) {
        const element = entry.target as HTMLElement;
        const key = element.dataset.chipKey;
        if (key) {
          if (element.offsetWidth > 0) chips[key] = element.offsetWidth;
        } else {
          width = entry.contentRect.width;
        }
      }
      setLayout((current) => {
        const changedChips = Object.entries(chips).some(([key, value]) => current.chips[key] !== value);
        if ((width === null || width === current.width) && !changedChips) return current;
        return { width: width ?? current.width, chips: changedChips ? { ...current.chips, ...chips } : current.chips };
      });
    });
    observerRef.current = observer;
    return () => {
      observer.disconnect();
      observerRef.current = null;
    };
  }, []);
  useEffect(() => {
    const observer = observerRef.current;
    const row = ref.current;
    if (!observer || !row) return;
    observer.observe(row);
    row.querySelectorAll('[data-chip-key]').forEach((chip) => observer.observe(chip));
  });
  return layout;
}

export function PlanUsageWidget({ collapsed, drawer = false }: PlanUsageWidgetProps) {
  const snapshot = useDashboardStore(selectPlanUsage);
  const [prefs] = usePlanUsagePrefs();
  const [open, setOpen] = useState(false);
  const [initialProvider, setInitialProvider] = useState<string | null>(null);
  // PAN-6057 D-14: the composer readout and /usage-limits open this popover on a provider's drill-in.
  useEffect(() => {
    const onOpen = (event: Event) => {
      const provider = (event as CustomEvent<{ provider?: string }>).detail?.provider ?? null;
      setInitialProvider(provider);
      setOpen(true);
    };
    window.addEventListener(OPEN_PLAN_USAGE_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_PLAN_USAGE_EVENT, onOpen);
  }, []);
  const rowRef = useRef<HTMLButtonElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const providers = visibleProviders(snapshot, prefs.hidden);
  const soon = providers.some((provider) =>
    activeAccount(provider)?.windows.some((window) => {
      const toReset = minutesToReset(window.resetsAt, Date.now());
      return toReset !== null && toReset <= 1;
    }));
  const nowMs = useNow(soon);
  const rowLayout = useRowLayout(rowRef);
  useRefreshOnMount();

  if (!snapshot || providers.length === 0) return null;

  const toggle = () => {
    setInitialProvider(null);
    setOpen((value) => !value);
  };
  const close = (restoreFocus: boolean) => {
    setOpen(false);
    setInitialProvider(null);
    if (restoreFocus) {
      requestAnimationFrame(() => wrapperRef.current?.querySelector<HTMLElement>('button[aria-label="Usage"], button[data-testid^="plan-usage-ring-"]')?.focus());
    }
  };
  const popover = open && (
    <PlanUsagePopover key={initialProvider ?? 'list'} snapshot={snapshot} nowMs={nowMs} anchorRef={wrapperRef} drawer={drawer} onClose={close} initialProvider={initialProvider} />
  );

  if (collapsed) {
    return (
      <div ref={wrapperRef} data-testid="plan-usage-widget-rail" className="flex shrink-0 flex-col items-center gap-0.5 border-t border-border py-1.5">
        {providers.map((provider) => (
          <RailRing key={provider.id} provider={provider} unit={prefs.unit} nowMs={nowMs} open={open} onToggle={toggle} />
        ))}
        {popover}
      </div>
    );
  }

  const chips = providers.map((provider) => chipModel(provider, prefs.unit, nowMs)).filter((chip): chip is ChipModel => chip !== null);
  const fit = fitChips(chips, rowLayout.width, rowLayout.chips);
  const hiddenChips = chips.filter((chip) => fit.hidden.has(chip.provider.id));
  const spinning = anyFetching(snapshot);

  return (
    <div
      ref={wrapperRef}
      data-testid="plan-usage-widget"
      className={`relative shrink-0 border-t border-border px-2 py-1.5 ${open ? 'bg-muted' : ''}`}
    >
      <div className="flex h-5 items-center gap-1.5 px-0.5">
        <button type="button" className="text-[11px] font-medium text-muted-foreground hover:text-foreground" onClick={toggle}>
          Plan usage
        </button>
        <span className="ml-auto text-[11px] text-muted-foreground" title={`Percentages show what is ${unitWord(prefs.unit)}`}>
          {prefs.unit === 'left' ? 'Left' : 'Used'}
        </span>
        <button
          type="button"
          className="list-row inline-flex rounded-md p-[3px] text-muted-foreground"
          title="Refresh usage data"
          aria-label="Refresh rate limits"
          disabled={spinning}
          onClick={requestPlanUsageRefresh}
        >
          <RefreshCw className={`h-3 w-3 ${spinning ? 'animate-spin' : ''}`} aria-hidden />
        </button>
      </div>
      {prefs.mode === 'detailed' ? (
        <button
          type="button"
          aria-label="Usage"
          aria-expanded={open}
          className="list-row flex max-h-[220px] w-full flex-col overflow-y-auto rounded-md py-0.5 text-left"
          onClick={toggle}
        >
          {providers.map((provider) => (
            <DetailRow key={provider.id} provider={provider} unit={prefs.unit} nowMs={nowMs} />
          ))}
        </button>
      ) : (
        <button
          ref={rowRef}
          type="button"
          aria-label="Usage"
          aria-expanded={open}
          className="list-row flex w-full items-center gap-1 overflow-hidden rounded-md pb-px pt-[3px] text-left"
          onClick={toggle}
        >
          {chips.map((chip) => (
            <Chip key={chip.provider.id} chip={chip} unit={prefs.unit} nowMs={nowMs} hidden={fit.hidden.has(chip.provider.id)} tight={fit.tight} />
          ))}
          {hiddenChips.length > 0 && (
            <span
              className="ml-0.5 shrink-0 rounded-md border border-border px-[5px] font-mono-ui text-[11px] leading-[18px] text-muted-foreground"
              title={hiddenChips.map((chip) => `${chip.provider.name} ${chip.text}`).join(', ')}
              data-testid="plan-usage-more"
            >
              +{hiddenChips.length}
            </span>
          )}
        </button>
      )}
      {popover}
    </div>
  );
}
