/**
 * ProviderUsageDetail — the provider drill-in inside the Usage popover
 * (PAN-6054 FR-7, WI-16). Every window of the active account with a
 * health-coloured bar (the only place health colour appears, FR-6), its
 * reset countdown and clock time, the pace line, credits with the provider's
 * Manage usage link, Claude's weekly breakdown by surface, and a read-only
 * accounts list. The snapshot carries no emails (D-16): clicking the account
 * fetches its email from the admin-only `GET /api/plan-usage/emails`.
 *
 * PAN-6055: prepaid balances (one row per currency), the Codex "ChatGPT
 * shared usage" row (D-12), and hub/HTTP-source accounts in the list. The
 * Manage usage link shows only when the provider has one.
 */
import type { PlanUsageAccount, PlanUsageBalance, PlanUsageCredits, PlanUsageProvider, PlanUsageWindow } from '@overdeck/contracts';
import { Check, ChevronLeft, ExternalLink, Gauge, TrendingDown, TrendingUp, TriangleAlert } from 'lucide-react';
import { useState } from 'react';

import { minutesSince, PlanUsageLogo, PopoverFooter, UnitToggle } from './planUsageShared';
import {
  activeAccount,
  evenPaceLeft,
  formatClock,
  formatBalance,
  formatDuration,
  formatMoney,
  health,
  initials,
  minutesToReset,
  pace,
  paceTick,
  shownPercent,
  unitWord,
  type PaceKey,
  type UsageHealth,
  type UsageUnit,
} from './usageFormat';

export interface ProviderUsageDetailProps {
  provider: PlanUsageProvider;
  nowMs: number;
  unit: UsageUnit;
  onToggleUnit: () => void;
  onBack: () => void;
}

const PACE_ICON: Record<PaceKey, typeof Gauge> = { ahead: TrendingUp, on: Gauge, under: TrendingDown };

/** Health colour of a bar fill: neutral when ok, warning at 80, destructive at 90 and beyond. */
export function healthFill(level: UsageHealth): string {
  if (level === 'warn') return 'bg-warning';
  if (level === 'crit' || level === 'exhausted') return 'bg-destructive';
  return 'bg-muted-foreground';
}

function windowName(window: PlanUsageWindow): string {
  if (window.kind === 'session') return '5h';
  if (window.kind === 'scoped') return window.modelScope ?? window.shortLabel;
  return window.label;
}

function WindowBlock({ window, unit, nowMs }: { window: PlanUsageWindow; unit: UsageUnit; nowMs: number }) {
  const value = shownPercent(window.usedPercent, unit);
  const level = health(window.usedPercent, window.limitReached);
  const toReset = minutesToReset(window.resetsAt, nowMs);
  const tick = paceTick(window, unit, nowMs);
  const windowPace = pace(window, nowMs);
  const Icon = windowPace ? PACE_ICON[windowPace.key] : null;
  const even = evenPaceLeft(window, nowMs);
  return (
    <div className="border-t border-border pb-1.5 pt-[7px] first:border-t-0" data-testid={`plan-usage-window-${window.id}`}>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span>
          <b className="font-medium">{windowName(window)}</b>
          {toReset !== null && (
            <span className="text-muted-foreground">
              {' · resets in '}<span className="font-mono-ui">{formatDuration(toReset)}</span> · {formatClock(window.resetsAt, nowMs)}
            </span>
          )}
        </span>
        <span className="font-mono-ui">{value}% {unitWord(unit)}</span>
      </div>
      <div className="relative mb-1 mt-[5px] h-1.5 rounded-sm bg-muted" data-health={level}>
        <i className={`absolute inset-y-0 left-0 rounded-sm ${healthFill(level)}`} style={{ width: `${value}%` }} data-testid="plan-usage-health-bar" />
        {tick !== null && <b className="absolute -bottom-0.5 -top-0.5 -ml-px w-0.5 rounded-sm bg-foreground" style={{ left: `${tick}%` }} title="Even pace" />}
      </div>
      {windowPace && Icon && (
        <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
          <Icon className="h-[11px] w-[11px]" aria-hidden />
          {windowPace.word}
          {even !== null && (
            <>
              <span className="mx-[3px]">·</span>Even pace: <span className="font-mono-ui">{even}%</span> left by now
            </>
          )}
        </div>
      )}
    </div>
  );
}

function creditsValue(credits: PlanUsageCredits): string {
  if (!credits.enabled) return 'Off';
  if (credits.unlimited) return 'Unlimited';
  if (credits.used !== null && credits.limit !== null) return `${formatMoney(credits.used, credits.currency)} of ${formatMoney(credits.limit, credits.currency)}`;
  if (credits.balance !== null) {
    return credits.currency ? `${formatMoney(credits.balance, credits.currency)} available` : `${credits.balance.toLocaleString('en-US')} available`;
  }
  if (credits.used !== null) return `${formatMoney(credits.used, credits.currency)} used`;
  return 'On';
}

function CreditsBlock({ provider, credits }: { provider: PlanUsageProvider; credits: PlanUsageCredits }) {
  const value = creditsValue(credits);
  const note = provider.id === 'claude'
    ? 'Usage credits cover you when you hit your plan limits.'
    : 'Credits pay for use beyond your plan limits.';
  return (
    <div className="border-t border-border pb-0.5 pt-2" data-testid="plan-usage-credits">
      <div className="flex justify-between text-xs font-medium">
        <span>{credits.title}</span>
        <span className={`font-mono-ui ${credits.enabled ? '' : 'text-muted-foreground'}`}>{value}</span>
      </div>
      <div className="text-[11.5px] text-muted-foreground">{note}</div>
      {provider.manageUsageUrl && (
        <a className="inline-flex items-center gap-1 text-[11.5px] text-primary hover:underline" href={provider.manageUsageUrl} target="_blank" rel="noreferrer">
          Manage usage in {provider.id === 'codex' ? 'ChatGPT' : provider.name}
          <ExternalLink className="h-[11px] w-[11px]" aria-hidden />
        </a>
      )}
    </div>
  );
}

function BalancesBlock({ balances }: { balances: readonly PlanUsageBalance[] }) {
  return (
    <div className="pb-0.5 pt-1" data-testid="plan-usage-balances">
      <div className="text-xs font-medium">Prepaid balance</div>
      {balances.map((balance) => (
        <div key={balance.currency} className="flex justify-between text-[12px]" data-testid={`plan-usage-balance-${balance.currency}`}>
          <span className="font-mono-ui">{formatBalance(balance.total, balance.currency)}</span>
          <span className="text-muted-foreground">
            {balance.granted !== null && <>granted <span className="font-mono-ui">{formatBalance(balance.granted, balance.currency)}</span></>}
            {balance.granted !== null && balance.toppedUp !== null && ' · '}
            {balance.toppedUp !== null && <>topped up <span className="font-mono-ui">{formatBalance(balance.toppedUp, balance.currency)}</span></>}
          </span>
        </div>
      ))}
    </div>
  );
}

/** D-12: Codex draws on the ChatGPT plan, so ChatGPT use counts against the same limits. */
function ChatGptSharedRow({ provider }: { provider: PlanUsageProvider }) {
  return (
    <div className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-border px-3 py-2" data-testid="plan-usage-chatgpt-shared">
      <span className="flex min-w-0 flex-1 flex-col leading-snug">
        <span className="text-xs font-medium">ChatGPT shared usage</span>
        <span className="text-[11.5px] text-muted-foreground">Codex uses your ChatGPT plan, so ChatGPT and Codex draw on these same limits.</span>
      </span>
      {provider.manageUsageUrl && (
        <a
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-[11.5px] text-foreground"
          href={provider.manageUsageUrl}
          target="_blank"
          rel="noreferrer"
        >
          Manage usage <ExternalLink className="h-[11px] w-[11px]" aria-hidden />
        </a>
      )}
    </div>
  );
}

function accountDetail(account: PlanUsageAccount): string {
  if (account.isNative) return `${account.label} · this machine`;
  // From the key: a hub or HTTP-source account with no reading has no source.
  if (account.key.includes(':hub:')) return 'CLIProxy hub · read only';
  if (account.key.startsWith('http:')) return 'HTTP quota source';
  return `CLIProxy pool · ${account.label}.json${account.routingRank === null ? '' : ` · routing rank ${account.routingRank}`}`;
}

function tightest(account: PlanUsageAccount): PlanUsageWindow | null {
  return account.windows.reduce<PlanUsageWindow | null>((best, window) => (!best || window.usedPercent > best.usedPercent ? window : best), null);
}

function AccountRow({ account, active, unit }: { account: PlanUsageAccount; active: boolean; unit: UsageUnit }) {
  const top = tightest(account);
  const detail = accountDetail(account);
  return (
    <div className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[12.5px]" data-testid={`plan-usage-account-${account.key}`}>
      <span className="inline-flex w-3.5 text-foreground">{active && <Check className="h-3.5 w-3.5" aria-label="Active account" />}</span>
      <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-muted text-[10px] font-medium text-muted-foreground">
        {initials(account.label)}
      </span>
      <span className="flex min-w-0 flex-1 flex-col leading-snug">
        <span className="truncate">
          {account.label}
          {account.plan && <span className="text-muted-foreground"> · {account.plan}</span>}
        </span>
        <span className="truncate text-[11.5px] text-muted-foreground">{detail}</span>
      </span>
      {top && (
        <span className="flex shrink-0 items-center gap-1.5">
          <span className="relative h-1.5 w-10 overflow-hidden rounded-sm bg-muted">
            <i className={`absolute inset-y-0 left-0 ${healthFill(health(top.usedPercent, top.limitReached))}`} style={{ width: `${shownPercent(top.usedPercent, unit)}%` }} />
          </span>
          <span className="font-mono-ui text-xs">{shownPercent(top.usedPercent, unit)}%</span>
        </span>
      )}
    </div>
  );
}

export function ProviderUsageDetail({ provider, nowMs, unit, onToggleUnit, onBack }: ProviderUsageDetailProps) {
  /** undefined: not asked yet; null: none on record or not readable. */
  const [email, setEmail] = useState<string | null | undefined>(undefined);
  const [emailError, setEmailError] = useState(false);
  const revealEmail = async (key: string) => {
    // No throw inside try/catch: the React Compiler cannot compile it.
    const res = await fetch('/api/plan-usage/emails').catch(() => null);
    const body = res?.ok
      ? ((await res.json().catch(() => null)) as { emails?: Record<string, string | null> } | null)
      : null;
    if (!body) {
      setEmailError(true);
      return;
    }
    setEmail(body.emails?.[key] ?? null);
    setEmailError(false);
  };
  const account = activeAccount(provider);
  const balances = account?.balances ?? [];
  const sharedChatGpt = provider.id === 'codex' && account !== null && account.status !== 'not_configured' && account.status !== 'unavailable';
  const updated = minutesSince(account?.checkedAt ?? null, nowMs);
  const lastGood = minutesSince(account?.lastGoodAt ?? null, nowMs);
  return (
    <div className="flex min-h-0 flex-col overflow-y-auto" data-testid={`plan-usage-detail-${provider.id}`}>
      <div className="flex items-center gap-1.5 border-b border-border px-3 pb-2 pt-2.5">
        <button type="button" className="list-row inline-flex rounded-md p-1" aria-label="Back to all providers" onClick={onBack}>
          <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
        </button>
        <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-border bg-background">
          <PlanUsageLogo providerId={provider.id} name={provider.name} size={14} />
        </span>
        <span className="whitespace-nowrap text-[13px] font-medium">
          {provider.name}
          {provider.planLong && <span className="font-normal text-muted-foreground"> · {provider.planLong}</span>}
        </span>
        {updated !== null && (
          <span className="ml-auto text-[11.5px] text-muted-foreground">Updated <span className="font-mono-ui">{updated}m</span> ago</span>
        )}
      </div>
      {account && (
        <div className="mx-3 mt-2.5 rounded-lg border border-border bg-background px-3 py-2.5">
          <div className="mb-1 flex items-center gap-2 text-xs">
            <button
              type="button"
              className="text-foreground hover:underline"
              title={email === undefined ? 'Click to reveal email' : undefined}
              onClick={() => { if (email === undefined) void revealEmail(account.key); }}
              data-testid="plan-usage-email"
            >
              {account.label}
              <span className="text-muted-foreground">
                {' · '}
                {emailError
                  ? 'email unavailable'
                  : email === undefined
                    ? 'show email'
                    : email === null
                      ? 'no email on record'
                      : <span className="font-mono-ui text-foreground">{email}</span>}
              </span>
            </button>
            <UnitToggle unit={unit} onToggle={onToggleUnit} />
          </div>
          {account.stale && (
            <div className="mb-1.5 mt-1 flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
              <TriangleAlert className="h-3.5 w-3.5" aria-hidden />
              <span>Refresh failed{lastGood === null ? '' : <> · last good reading <span className="font-mono-ui">{lastGood}m</span> ago</>}</span>
            </div>
          )}
          {account.windows.length === 0 && balances.length === 0 && (
            <div className="py-1 text-[11.5px] text-muted-foreground">{account.error ?? (account.status === 'fetching' ? 'Loading usage…' : 'No usage reported')}</div>
          )}
          {account.windows.map((window) => <WindowBlock key={window.id} window={window} unit={unit} nowMs={nowMs} />)}
          {balances.length > 0 && <BalancesBlock balances={balances} />}
          {account.credits && <CreditsBlock provider={provider} credits={account.credits} />}
        </div>
      )}
      {sharedChatGpt && <ChatGptSharedRow provider={provider} />}
      {account && account.breakdown.length > 0 && (
        <div className="mx-1 mt-2.5" data-testid="plan-usage-breakdown">
          <div className="eyebrow px-2 pb-1">This week by surface</div>
          {account.breakdown.map((row) => (
            <div key={row.key} className="flex justify-between px-2 py-0.5 text-[12.5px]">
              <span>{row.label}</span>
              <span className="font-mono-ui text-muted-foreground">{row.percentOfLimit}% of limit</span>
            </div>
          ))}
        </div>
      )}
      <div className="mx-1 mb-1 mt-2.5">
        <div className="flex items-center justify-between px-2 pb-1">
          <span className="eyebrow">Accounts</span>
          <span className="text-[11.5px] text-muted-foreground">{unit === 'left' ? 'Left' : 'Used'}</span>
        </div>
        {provider.accounts.filter((entry) => entry.status !== 'not_configured' || entry.key === provider.activeAccountKey).map((entry) => (
          <AccountRow key={entry.key} account={entry} active={entry.key === provider.activeAccountKey} unit={unit} />
        ))}
      </div>
      <PopoverFooter settingsLink={false} />
    </div>
  );
}
