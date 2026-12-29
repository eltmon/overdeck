/**
 * Usage page filters mirrored in the URL (PAN-6056 WI-16):
 * `/usage?metric=&period=&hide=&machines=&breakdown=&focus=`, written with
 * `history.replaceState` so a filter change never grows the back stack, and
 * re-read on `popstate`. When the URL names no metric or period, the last
 * choice comes from localStorage `overdeck.usage.prefs` (metric, period and
 * hidden providers; defaults Limits, 30 days, none hidden).
 */
import { useEffect, useState } from 'react';

import type { UsageBreakdown, UsageMetric, UsagePeriod } from './usageTypes';

export const USAGE_PREFS_KEY = 'overdeck.usage.prefs';

export const USAGE_METRICS: readonly UsageMetric[] = ['limits', 'cost', 'tokens'];
export const USAGE_PERIODS: readonly UsagePeriod[] = ['today', '24h', '7d', '30d', '90d'];
const BREAKDOWNS: readonly UsageBreakdown[] = ['model', 'project', 'issue', 'bucket'];

export interface UsageUrlState {
  metric: UsageMetric;
  period: UsagePeriod;
  hiddenProviders: string[];
  /** `self` and linked machines' environment ids. */
  machines: string[];
  breakdown: UsageBreakdown;
  /** A breakdown row to scroll to and highlight (a project, issue id or model). */
  focus: string | null;
}

interface StoredPrefs { metric?: unknown; period?: unknown; hiddenProviders?: unknown }

function readPrefs(): StoredPrefs {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(USAGE_PREFS_KEY) ?? '{}') as unknown;
    return typeof parsed === 'object' && parsed !== null ? parsed as StoredPrefs : {};
  } catch {
    return {};
  }
}

const pick = <T extends string>(values: readonly T[], value: unknown): T | null =>
  typeof value === 'string' && (values as readonly string[]).includes(value) ? value as T : null;

const list = (value: string | null): string[] => (value ?? '').split(',').map((part) => part.trim()).filter(Boolean);

export function readUsageUrlState(): UsageUrlState {
  const params = new URLSearchParams(window.location.search);
  const prefs = readPrefs();
  const storedHidden = Array.isArray(prefs.hiddenProviders) ? prefs.hiddenProviders.filter((id): id is string => typeof id === 'string') : [];
  const machines = list(params.get('machines'));
  return {
    metric: pick(USAGE_METRICS, params.get('metric')) ?? pick(USAGE_METRICS, prefs.metric) ?? 'limits',
    period: pick(USAGE_PERIODS, params.get('period')) ?? pick(USAGE_PERIODS, prefs.period) ?? '30d',
    hiddenProviders: params.has('hide') ? list(params.get('hide')) : storedHidden,
    machines: machines.length > 0 ? machines : ['self'],
    // The mockup's "day" tab is the bucket breakdown.
    breakdown: pick(BREAKDOWNS, params.get('breakdown') === 'day' ? 'bucket' : params.get('breakdown')) ?? 'model',
    focus: params.get('focus'),
  };
}

function writeUsageUrlState(state: UsageUrlState): void {
  const url = new URL(window.location.href);
  const set = (key: string, value: string | null) => {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  };
  set('metric', state.metric);
  set('period', state.period);
  set('hide', state.hiddenProviders.length > 0 ? state.hiddenProviders.join(',') : null);
  set('machines', state.machines.length === 1 && state.machines[0] === 'self' ? null : state.machines.join(','));
  set('breakdown', state.breakdown === 'model' ? null : state.breakdown);
  set('focus', state.focus);
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  try {
    window.localStorage.setItem(USAGE_PREFS_KEY, JSON.stringify({
      metric: state.metric, period: state.period, hiddenProviders: state.hiddenProviders,
    }));
  } catch {
    // Storage full or blocked: the URL still holds the state.
  }
}

export function useUsageUrlState() {
  const [state, setState] = useState<UsageUrlState>(readUsageUrlState);

  useEffect(() => {
    const onPopState = () => setState(readUsageUrlState());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const update = (patch: Partial<UsageUrlState>) => {
    setState((previous) => {
      const next = { ...previous, ...patch };
      writeUsageUrlState(next);
      return next;
    });
  };

  return { ...state, update };
}
