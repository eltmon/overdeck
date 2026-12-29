/** Number formats the Usage page shares (PAN-6056). Money goes through `useMoneyFormat`. */
import { PROVIDER_BRANDS } from '../shared/branding';
import type { UsagePeriod } from './usageTypes';

/** Compact token count: 980, 12.3K, 4.5M, 1.2B. */
export function formatTokenCount(tokens: number): string {
  const abs = Math.abs(tokens);
  if (abs >= 1e9) return `${(tokens / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${(tokens / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(tokens / 1e3).toFixed(1)}K`;
  return `${Math.round(tokens)}`;
}

/** Why a cost is a lower bound (PAN-7459): cache writes recorded before Overdeck kept their duration. */
export function unknownCacheWriteText(tokens: number): string {
  return `At least this much: ${formatTokenCount(tokens)} cache-write tokens have no recorded duration, so they count at the lower 5-minute price.`;
}

/** A 0..1 share as a percentage with one decimal under 10 %: 2.1%, 34%. */
export function formatShare(share: number): string {
  const percent = share * 100;
  return `${percent > 0 && percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`;
}

/** The brand color of a spend provider; unknown providers take the muted text color. */
export function providerColor(provider: string): string {
  const brand = (PROVIDER_BRANDS as Record<string, { color: string } | undefined>)[provider];
  if (brand) return brand.color;
  if (typeof window === 'undefined') return 'gray';
  return getComputedStyle(document.documentElement).getPropertyValue('--muted-foreground').trim() || 'gray';
}

const SHORT_DATE = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const HOUR = new Intl.DateTimeFormat(undefined, { hour: 'numeric' });

/** A bucket label: "Dec 5" for a UTC day, the local hour for an hourly bucket. */
export function bucketLabel(startMs: number, hourly: boolean): string {
  return hourly ? HOUR.format(new Date(startMs)) : SHORT_DATE.format(new Date(startMs));
}

/** Display names for spend providers (event `provider`) and plan providers (snapshot ids). */
export const USAGE_PROVIDER_NAMES: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  custom: 'Other',
  claude: 'Claude',
  codex: 'Codex',
};

export const providerName = (id: string) => USAGE_PROVIDER_NAMES[id] ?? id;

/** The period as prose: "past 30 days". */
export const PERIOD_PHRASE: Record<UsagePeriod, string> = {
  today: 'today',
  '24h': 'past 24 hours',
  '7d': 'past 7 days',
  '30d': 'past 30 days',
  '90d': 'past 90 days',
};
