/**
 * PAN-6054: pure formatting and derivations for the plan-usage widget,
 * popover and drill-in. Reimplements the approved mockup's model
 * (`.pan/drafts/pan-2065-mockup/js/model.js`) over the contract snapshot.
 */
import {
  formatMoney as formatSharedMoney,
  isValidCurrencyCode,
  USD_DISPLAY,
  type PlanUsageAccount,
  type PlanUsageProvider,
  type PlanUsageWindow,
} from '@overdeck/contracts';

export type UsageUnit = 'used' | 'left';
export type UsageHealth = 'ok' | 'warn' | 'crit' | 'exhausted';
export type PaceKey = 'ahead' | 'on' | 'under';

/** D-15: health thresholds on used %. */
export const USAGE_WARN_PERCENT = 80;
export const USAGE_CRIT_PERCENT = 90;
export const USAGE_EXHAUSTED_PERCENT = 99.5;

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Round used first; Remaining = 100 − rounded used. */
export function shownPercent(used: number, unit: UsageUnit): number {
  const rounded = Math.round(used);
  return unit === 'left' ? 100 - rounded : rounded;
}

export function unitWord(unit: UsageUnit): 'used' | 'left' {
  return unit === 'left' ? 'left' : 'used';
}

/** Minutes until `resetsAt` (never negative); null without a reset time. */
export function minutesToReset(resetsAt: string | null, nowMs: number): number | null {
  if (resetsAt === null) return null;
  const at = Date.parse(resetsAt);
  if (Number.isNaN(at)) return null;
  return Math.max(0, (at - nowMs) / 60_000);
}

/** "now", "5m", "3h 54m", "2d 4h". */
export function formatDuration(min: number | null): string {
  if (min === null) return '';
  if (min < 1) return 'now';
  const days = Math.floor(min / 1440);
  const hours = Math.floor((min % 1440) / 60);
  const mins = Math.floor(min % 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function clock(date: Date): string {
  const hours = date.getHours();
  const ampm = hours >= 12 ? 'PM' : 'AM';
  return `${hours % 12 || 12}:${String(date.getMinutes()).padStart(2, '0')} ${ampm}`;
}

/** Same day "4:12 PM", else "Thu 4:12 PM"; '' without a time. */
export function formatClock(iso: string | null, nowMs: number): string {
  if (iso === null) return '';
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '';
  const date = new Date(at);
  const sameDay = date.toDateString() === new Date(nowMs).toDateString();
  return sameDay ? clock(date) : `${DAY_NAMES[date.getDay()]} ${clock(date)}`;
}

/** How much of the window has elapsed, 0..100; null when the window length or reset is unknown. */
export function elapsedPercent(window: PlanUsageWindow, nowMs: number): number | null {
  const toReset = minutesToReset(window.resetsAt, nowMs);
  if (window.windowMinutes === null || window.windowMinutes <= 0 || toReset === null) return null;
  return Math.max(0, Math.min(100, ((window.windowMinutes - toReset) / window.windowMinutes) * 100));
}

export interface Pace {
  key: PaceKey;
  word: string;
  tip: string;
}

/** used − elapsed: > +5 ahead, < −5 under, else on pace. Null without an elapsed figure. */
export function pace(window: PlanUsageWindow, nowMs: number): Pace | null {
  const elapsed = elapsedPercent(window, nowMs);
  if (elapsed === null) return null;
  const diff = window.usedPercent - elapsed;
  if (diff > 5) return { key: 'ahead', word: 'Ahead of pace', tip: 'Ahead of pace: spending faster than the window elapses' };
  if (diff < -5) return { key: 'under', word: 'Under pace', tip: 'Under pace: headroom left for the rest of the window' };
  return { key: 'on', word: 'On pace', tip: 'On pace with the window' };
}

/** The even-pace mark on a bar, in the bar's own terms. */
export function paceTick(window: PlanUsageWindow, unit: UsageUnit, nowMs: number): number | null {
  const elapsed = elapsedPercent(window, nowMs);
  if (elapsed === null) return null;
  return unit === 'left' ? 100 - elapsed : elapsed;
}

/** What would be left by now at an even pace. */
export function evenPaceLeft(window: PlanUsageWindow, nowMs: number): number | null {
  const elapsed = elapsedPercent(window, nowMs);
  return elapsed === null ? null : Math.round(100 - elapsed);
}

export function health(used: number, limitReached: boolean): UsageHealth {
  if (limitReached || used >= USAGE_EXHAUSTED_PERCENT) return 'exhausted';
  if (used >= USAGE_CRIT_PERCENT) return 'crit';
  if (used >= USAGE_WARN_PERCENT) return 'warn';
  return 'ok';
}

/** The provider's preferred window (PAN-6055), else the one with the highest used %, scoped windows included. */
export function headline(account: PlanUsageAccount | null): PlanUsageWindow | null {
  if (!account) return null;
  const preferred = account.windows.find((window) => window.preferred === true);
  if (preferred) return preferred;
  return account.windows.reduce<PlanUsageWindow | null>((best, window) => (!best || window.usedPercent > best.usedPercent ? window : best), null);
}

/** Minutes until the soonest reset of a window with any use; null when none. */
export function soonestReset(account: PlanUsageAccount | null, nowMs: number): number | null {
  if (!account) return null;
  const minutes = account.windows
    .filter((window) => window.usedPercent > 0)
    .map((window) => minutesToReset(window.resetsAt, nowMs))
    .filter((value): value is number => value !== null);
  return minutes.length === 0 ? null : Math.min(...minutes);
}

/** Health colour of a bar fill: neutral when ok, warning at 80, destructive at 90 and beyond. */
export function healthFill(level: UsageHealth): string {
  if (level === 'warn') return 'bg-warning';
  if (level === 'crit' || level === 'exhausted') return 'bg-destructive';
  return 'bg-muted-foreground';
}

export type AccountGroup = 'main' | 'not-checked' | 'signed-out' | 'unavailable';

/**
 * PAN-6058 (D-8): where an account sits in the drill-in's accounts list.
 * Signed out: the last read failed with 401/403 or the login is missing.
 * Usage unavailable: the account cannot report usage (including usage access
 * turned off), or failed with nothing to show. Not checked: never read yet.
 */
export function accountGroup(account: PlanUsageAccount): AccountGroup {
  // A not_configured account with a reason (usage access turned off) is unavailable, not signed out.
  if (account.needsSignIn || (account.status === 'not_configured' && account.error === null)) return 'signed-out';
  if (account.status === 'not_configured' || account.status === 'unavailable') return 'unavailable';
  if (account.status === 'error' && account.windows.length === 0) return 'unavailable';
  if (account.status === 'fetching' && account.windows.length === 0 && account.checkedAt === null) return 'not-checked';
  return 'main';
}

/** The account a provider's chip and row describe. */
export function activeAccount(provider: PlanUsageProvider): PlanUsageAccount | null {
  return provider.accounts.find((account) => account.key === provider.activeAccountKey) ?? null;
}

function statusRank(account: PlanUsageAccount | null): number {
  switch (account?.status) {
    case 'ok': return 0;
    case 'fetching': return 1;
    case 'error': return 2;
    // not_configured, needs_consent, unavailable: nothing to show.
    default: return 3;
  }
}

function primaryMax(account: PlanUsageAccount | null): number {
  if (!account) return 0;
  return Math.max(0, ...account.windows.filter((window) => window.kind !== 'scoped').map((window) => window.usedPercent));
}

/** Reporting providers first, then the tightest (highest non-scoped used) first. */
export function sortProvidersByTightest(providers: readonly PlanUsageProvider[]): PlanUsageProvider[] {
  return [...providers].sort((a, b) => {
    const left = activeAccount(a);
    const right = activeAccount(b);
    return statusRank(left) - statusRank(right) || primaryMax(right) - primaryMax(left);
  });
}

/** "dana@overdeck.local" → "d•••@overdeck.local". */
export function redactEmail(email: string | null): string {
  if (!email) return '';
  const at = email.indexOf('@');
  if (at <= 0) return '•••';
  return `${email[0]}•••${email.slice(at)}`;
}

/** Up to two initials from a label ("Claude Code sign-in" → "CC", "work" → "W"). */
export function initials(label: string): string {
  const words = label.split(/[\s._-]+/).filter((word) => /^[A-Za-z0-9]/.test(word));
  return words.slice(0, 2).map((word) => word[0]!.toUpperCase()).join('') || '?';
}

/**
 * A provider-reported amount in the provider's own currency. It is not a
 * cost estimate, so it is never converted to the display currency: the
 * shared formatter runs at rate 1 in that currency.
 */
export function formatMoney(amount: number, currency: string | null): string {
  if (!currency) return amount.toLocaleString('en-US', { maximumFractionDigits: 2 });
  const code = currency.toUpperCase();
  if (!isValidCurrencyCode(code)) return `${amount.toFixed(2)} ${code}`;
  return formatSharedMoney(amount, { ...USD_DISPLAY, currency: code, requestedCurrency: code, usdRate: 1, locale: 'en-US' });
}

/** O9: at the limit with credits on, what pays for more use (" · $12.34 bal"). */
export function overageSuffix(account: PlanUsageAccount | null): string {
  const top = headline(account);
  const credits = account?.credits;
  if (!top || top.usedPercent < USAGE_EXHAUSTED_PERCENT || !credits || !credits.enabled) return '';
  if (credits.unlimited) return ' · Unlimited';
  if (credits.balance === null) return '';
  if (credits.currency) return ` · ${formatMoney(credits.balance, credits.currency)} bal`;
  return ` · ${Math.round(credits.balance).toLocaleString('en-US')} credits`;
}

/**
 * A prepaid amount with the currency's narrow symbol ("¥110.00", "$4.20"):
 * the shared formatter's output without the country letters en-US puts
 * before some symbols ("CN¥" → "¥").
 */
export function formatBalance(amount: number, currency: string): string {
  return formatMoney(amount, currency).replace(/^([-−]?)[A-Z]{1,3}(?=[^\sA-Za-z0-9])/, '$1');
}

/** Prepaid balances as "¥110.00 · $4.20"; '' when there are none (PAN-6055). */
export function balanceText(account: PlanUsageAccount | null): string {
  const balances = account?.balances ?? [];
  return balances.map((balance) => formatBalance(balance.total, balance.currency)).join(' · ');
}
