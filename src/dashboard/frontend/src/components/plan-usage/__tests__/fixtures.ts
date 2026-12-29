/** PAN-6054: plan-usage snapshot builders for the frontend tests. */
import type { PlanUsageAccount, PlanUsageProvider, PlanUsageSnapshot, PlanUsageWindow } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { TooltipProvider } from '../../shared/Tooltip';

/** PAN-6058: the Usage popover reads the machines query, so widget renders need a QueryClient; the rings have tooltips. */
export function withQueryClient(node: ReactNode): ReactNode {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return createElement(QueryClientProvider, { client }, createElement(TooltipProvider, null, node));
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

// ─── PAN-6055: S2 providers ──────────────────────────────────────────────────

/** A provider outside Claude/Codex, active on its first account. */
export function s2Provider(id: string, name: string, accounts: PlanUsageAccount[], over: Partial<PlanUsageProvider> = {}): PlanUsageProvider {
  const active = accounts[0] ?? null;
  return {
    id,
    name,
    plan: active?.plan ?? null,
    planLong: active?.plan ?? null,
    manageUsageUrl: null,
    activeAccountKey: active?.key ?? null,
    accounts,
    ...over,
  };
}

export const ACCESS_ASK = "Allow usage access to show this agent's limits.";
export const ANTIGRAVITY_NO_LIMITS =
  'Antigravity is using a Gemini API key or Agent Platform, which have no plan limits. ' +
  'Sign in with Google in Settings → Providers → Google to use your Google AI plan.';

export function kimiProvider(): PlanUsageProvider {
  return s2Provider('kimi', 'Kimi Code', [account({
    key: 'kimi:native', label: 'Kimi Code sign-in', source: 'api', windows: [win({ id: 'weekly', usedPercent: 47 }, 3 * 1440)],
  })]);
}

export function deepseekProvider(): PlanUsageProvider {
  return s2Provider('deepseek', 'DeepSeek', [account({
    key: 'deepseek:key', label: 'DeepSeek API key', plan: 'Prepaid', source: 'api',
    balances: [
      { currency: 'CNY', total: 110, granted: 10, toppedUp: 100 },
      { currency: 'USD', total: 4.2, granted: 0, toppedUp: 4.2 },
    ],
  })]);
}

export function copilotConsentProvider(): PlanUsageProvider {
  return s2Provider('copilot', 'Copilot', [account({
    key: 'copilot:native', label: 'Copilot', status: 'needs_consent', error: ACCESS_ASK, source: null, checkedAt: null, lastGoodAt: null,
  })]);
}

export function antigravityProvider(): PlanUsageProvider {
  return s2Provider('antigravity', 'Antigravity', [account({
    key: 'antigravity:native', label: 'Antigravity', status: 'unavailable', error: ANTIGRAVITY_NO_LIMITS, source: null, checkedAt: null, lastGoodAt: null,
  })]);
}

export function cursorProvider(): PlanUsageProvider {
  return s2Provider('cursor', 'Cursor', [account({
    key: 'cursor:key', label: 'Cursor session', plan: 'Pro', source: 'api',
    windows: [
      win({ id: 'monthly', usedPercent: 72, label: 'Plan', shortLabel: 'Plan' }, 20 * 1440),
      win({ id: 'pool:cursor-models', kind: 'pool', label: 'Cursor Models', shortLabel: 'Cursor', usedPercent: 64, windowMinutes: null, preferred: true }, 20 * 1440),
    ],
  })]);
}

/** A hub-style account whose windows belong to two pool groups. */
export function groupedProvider(): PlanUsageProvider {
  return s2Provider('http:0a1b2c3d', 'Team quota', [account({
    key: 'http:0a1b2c3d:team', label: 'Team', source: 'http',
    windows: [
      win({ id: 'session', usedPercent: 42, group: 'Gemini' }),
      win({ id: 'pool:flash', kind: 'pool', label: 'Flash', shortLabel: 'Flash', usedPercent: 10, windowMinutes: null, group: 'Gemini' }),
      win({ id: 'pool:sonnet', kind: 'pool', label: 'Sonnet', shortLabel: 'Sonnet', usedPercent: 30, windowMinutes: null, group: 'Claude' }),
    ],
  })]);
}
