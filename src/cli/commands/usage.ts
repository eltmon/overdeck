/**
 * `pan usage [--json] [--refresh]` (PAN-6054): plan usage for the Claude and
 * Codex accounts, read from the dashboard's `GET /api/plan-usage` (or
 * `POST /api/plan-usage/refresh` with `--refresh`). `--json` prints the route
 * body unchanged: the same snapshot the usage widget shows, without emails
 * (D-16). Text mode prints one block per provider, in snapshot order. The
 * formatting helpers live here because the CLI must not import frontend code.
 *
 * PAN-6055 (FR-8): a provider with no usage to show is one line — not set
 * up, usage access off, needs usage access, or the provider's own reason —
 * and prepaid balances print as one `balance` line.
 */
import type { PlanUsageAccount, PlanUsageBalance, PlanUsageProvider, PlanUsageSnapshot, PlanUsageWindow } from '@overdeck/contracts';

import { withSettingsAddress } from '../settings-links.js';
import { callDashboard, errorText, isDashboardUnreachable } from './dashboard-call.js';

export const USAGE_NOT_RUNNING = 'Dashboard is not running. Start it with pan up.';

export interface UsageDeps {
  call: (refresh: boolean) => Promise<{ status: number; json: unknown }>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  now: () => number;
}

const defaultDeps = (): UsageDeps => ({
  call: async (refresh) => {
    const response = refresh
      ? await callDashboard('/api/plan-usage/refresh', { method: 'POST' })
      : await callDashboard('/api/plan-usage', { method: 'GET' });
    if (!response.ok) return { status: response.status, json: { error: await errorText(response) } };
    return { status: response.status, json: await response.json().catch(() => null) };
  },
  stdout: (text) => console.log(text),
  stderr: (text) => console.error(text),
  now: () => Date.now(),
});

/** "3h 54m", "2d 4h", "12m", "<1m". */
export function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return '<1m';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

/** "Thu 4:12 PM" in the local time zone. */
function clockTime(ms: number): string {
  const date = new Date(ms);
  const day = date.toLocaleDateString('en-US', { weekday: 'short' });
  const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return `${day} ${time}`;
}

function windowLine(window: PlanUsageWindow, nowMs: number): string {
  const used = `${Math.round(window.usedPercent)}% used`;
  const reset = window.resetsAt === null ? null : Date.parse(window.resetsAt);
  const resets = reset === null || Number.isNaN(reset)
    ? ''
    : `   resets in ${formatDuration(reset - nowMs)} (${clockTime(reset)})`;
  const limit = window.limitReached ? '   limit reached' : '';
  return `  ${window.label.padEnd(16)} ${used.padStart(9)}${resets}${limit}`;
}

function accountStateLine(account: PlanUsageAccount, nowMs: number): string | null {
  if (account.status === 'fetching') return '  checking…';
  if (account.status !== 'error') return null;
  const lastGood = account.lastGoodAt === null ? null : Date.parse(account.lastGoodAt);
  const stale = account.stale && lastGood !== null && !Number.isNaN(lastGood)
    ? ` (stale: last good ${formatDuration(nowMs - lastGood)} ago)`
    : '';
  return `  error: ${account.error ?? 'unknown'}${stale}`;
}

function poolLine(account: PlanUsageAccount): string {
  const rank = account.routingRank === null ? '' : `  rank ${account.routingRank}`;
  const weekly = account.windows.find((window) => window.kind === 'weekly');
  const usage = weekly ? `  weekly ${Math.round(weekly.usedPercent)}%` : account.error ? `  ${account.error}` : '';
  // From the key: a hub or HTTP-source account with no reading has no source.
  const kind = account.key.includes(':hub:') ? 'hub' : account.key.startsWith('http:') ? 'http' : 'pool';
  return `  ${kind} ${account.label}${rank}${usage}`;
}

const CURRENCY_SYMBOLS: Record<string, string> = { CNY: '¥', USD: '$', EUR: '€', GBP: '£' };

/** "  balance  ¥110.00 · $4.20". */
function balanceLine(balances: readonly PlanUsageBalance[]): string {
  const amounts = balances.map((balance) => {
    const symbol = CURRENCY_SYMBOLS[balance.currency.toUpperCase()];
    const amount = balance.total.toFixed(2);
    return symbol ? `${symbol}${amount}` : `${amount} ${balance.currency}`;
  });
  return `  balance  ${amounts.join(' · ')}`;
}

/** The one-line form for a provider whose active account has no usage to show; null otherwise. */
function noUsageLine(name: string, account: PlanUsageAccount): string | null {
  if (account.status === 'needs_consent') return `${name} · needs usage access (allow it in Settings → Usage)`;
  if (account.status === 'not_configured') {
    return account.error === 'Usage access is off' ? `${name} · usage access is off` : `${name} · not set up`;
  }
  if (account.status === 'unavailable') return `${name} · ${account.error ?? 'no plan usage'}`;
  return null;
}

/** The text block for one provider. */
export function providerBlock(provider: PlanUsageProvider, nowMs: number): string[] {
  const active = provider.accounts.find((account) => account.key === provider.activeAccountKey) ?? null;
  if (active === null) return [`${provider.name} · not set up`];
  const noUsage = noUsageLine(provider.name, active);
  const lines = [noUsage ?? `${provider.name}${provider.plan ? ` · ${provider.plan}` : ''}`];
  const state = accountStateLine(active, nowMs);
  if (state) lines.push(state);
  for (const window of active.windows) lines.push(windowLine(window, nowMs));
  const balances = active.balances ?? [];
  if (balances.length > 0) lines.push(balanceLine(balances));
  if (active.windows.length === 0 && balances.length === 0 && !state && !noUsage) lines.push('  no usage reported');
  for (const account of provider.accounts) {
    if (!account.isNative && account.key !== active.key) lines.push(poolLine(account));
  }
  return lines;
}

export async function runUsage(options: { json?: boolean; refresh?: boolean }, deps: UsageDeps = defaultDeps()): Promise<number> {
  let answer: { status: number; json: unknown };
  try {
    answer = await deps.call(options.refresh === true);
  } catch (error) {
    deps.stderr(isDashboardUnreachable(error) ? USAGE_NOT_RUNNING : (error as Error).message);
    return 1;
  }
  if (answer.status !== 200) {
    deps.stderr(`pan usage failed: ${String((answer.json as { error?: unknown } | null)?.error ?? `HTTP ${answer.status}`)}`);
    return 1;
  }
  if (options.json) {
    deps.stdout(JSON.stringify(answer.json, null, 2));
    return 0;
  }
  const snapshot = answer.json as PlanUsageSnapshot;
  if (snapshot.providers.length === 0) {
    deps.stdout('No plan usage yet: the dashboard has not read any account.');
    return 0;
  }
  const blocks = snapshot.providers.map((provider) => providerBlock(provider, deps.now()).join('\n'));
  deps.stdout(withSettingsAddress(blocks.join('\n\n'), process.stdout));
  return 0;
}

export async function usageCommand(options: { json?: boolean; refresh?: boolean }): Promise<void> {
  const code = await runUsage(options);
  const { exitCli } = await import('../exit.js');
  await exitCli(code);
}
