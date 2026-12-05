/** PAN-6054: plan-usage snapshot builders for the frontend tests. */
import type { PlanUsageAccount, PlanUsageProvider, PlanUsageSnapshot, PlanUsageWindow } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';

/** PAN-6058: the Usage popover reads the machines query, so widget renders need a QueryClient. */
export function withQueryClient(node: ReactNode): ReactNode {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return createElement(QueryClientProvider, { client }, node);
}

export const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const MIN = 60_000;

export function win(over: Partial<PlanUsageWindow> & { id: string; usedPercent: number }, resetInMin = 234): PlanUsageWindow {
  const kind = over.kind ?? (over.id === 'session' ? 'session' : over.id === 'weekly' ? 'weekly' : over.id.startsWith('scoped:') ? 'scoped' : 'monthly');
  const label = kind === 'session' ? '5-hour' : kind === 'weekly' ? 'Weekly' : kind === 'scoped' ? `Weekly · ${over.modelScope ?? 'Fable'}` : 'Monthly';
  const shortLabel = kind === 'session' ? '5h' : kind === 'weekly' ? 'Wk' : kind === 'scoped' ? (over.modelScope ?? 'Fable') : 'Mo';
  return {
    kind,
    label,
    shortLabel,
    resetsAt: new Date(NOW + resetInMin * MIN).toISOString(),
    windowMinutes: kind === 'session' ? 300 : kind === 'monthly' ? 43_200 : 10_080,
    modelScope: kind === 'scoped' ? (over.modelScope ?? 'Fable') : null,
    limitReached: false,
    ...over,
  };
}

export function account(over: Partial<PlanUsageAccount> & { key: string }): PlanUsageAccount {
  const provider = over.key.split(':')[0]!;
  return {
    provider,
    label: provider === 'claude' ? 'Claude Code sign-in' : 'Codex sign-in',
    email: null,
    isNative: !over.key.includes(':pool:'),
    plan: null,
    status: 'ok',
    error: null,
    stale: false,
    source: 'oauth',
    checkedAt: new Date(NOW - 2 * MIN).toISOString(),
    lastGoodAt: new Date(NOW - 2 * MIN).toISOString(),
    windows: [],
    credits: null,
    breakdown: [],
    routingRank: null,
    resetCredits: null,
    needsSignIn: false,
    ...over,
  };
}

export function provider(id: 'claude' | 'codex', accounts: PlanUsageAccount[], over: Partial<PlanUsageProvider> = {}): PlanUsageProvider {
  const active = accounts.find((a) => a.status !== 'not_configured') ?? null;
  return {
    id,
    name: id === 'claude' ? 'Claude' : 'Codex',
    plan: active?.plan ?? null,
    planLong: active?.plan ? `${id === 'claude' ? 'Claude' : 'ChatGPT'} ${active.plan}` : null,
    manageUsageUrl: id === 'claude' ? 'https://claude.ai/settings/usage' : 'https://chatgpt.com/#settings/Usage',
    activeAccountKey: active?.key ?? null,
    preferredAccountKey: null,
    accounts,
    ...over,
  };
}

export function snapshot(providers: PlanUsageProvider[]): PlanUsageSnapshot {
  return { generatedAt: new Date(NOW).toISOString(), refreshMinutes: 5, claudePolling: true, providers };
}

/** Claude 42 % 5h / 18 % weekly / Fable 3 %; Codex 61 % 5h / 34 % weekly. */
export function mixedSnapshot(): PlanUsageSnapshot {
  return snapshot([
    provider('claude', [account({
      key: 'claude:native', plan: 'Max 20x', email: 'dana@overdeck.local',
      windows: [win({ id: 'session', usedPercent: 42 }), win({ id: 'weekly', usedPercent: 18 }, 3 * 1440), win({ id: 'scoped:fable', usedPercent: 3 }, 3 * 1440)],
    })]),
    provider('codex', [account({
      key: 'codex:native', plan: 'Pro 200',
      windows: [win({ id: 'session', usedPercent: 61 }, 125), win({ id: 'weekly', usedPercent: 34 }, 4 * 1440)],
    })]),
  ]);
}
