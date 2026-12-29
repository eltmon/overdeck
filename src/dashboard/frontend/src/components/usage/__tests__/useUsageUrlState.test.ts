import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { getTabFromPath } from '../../../App/routes';
import { navigateToUsage } from '../navigateToUsage';
import { USAGE_PREFS_KEY, useUsageUrlState } from '../useUsageUrlState';

// PAN-6056 WI-16: Usage page filters live in the URL, with stored prefs as the fallback.

function at(path: string): void {
  window.history.replaceState(null, '', path);
}

afterEach(() => {
  window.localStorage.removeItem(USAGE_PREFS_KEY);
  at('/');
});

describe('useUsageUrlState', () => {
  it('prefers the URL over stored prefs', () => {
    window.localStorage.setItem(USAGE_PREFS_KEY, JSON.stringify({ metric: 'cost' }));
    at('/usage?metric=tokens&period=7d');
    const { result } = renderHook(() => useUsageUrlState());
    expect(result.current.metric).toBe('tokens');
    expect(result.current.period).toBe('7d');
  });

  it('falls back to stored prefs, then to Limits and 30 days', () => {
    window.localStorage.setItem(USAGE_PREFS_KEY, JSON.stringify({ metric: 'cost', period: '90d' }));
    at('/usage');
    expect(renderHook(() => useUsageUrlState()).result.current).toMatchObject({ metric: 'cost', period: '90d' });
    window.localStorage.removeItem(USAGE_PREFS_KEY);
    expect(renderHook(() => useUsageUrlState()).result.current).toMatchObject({ metric: 'limits', period: '30d', machines: ['self'], breakdown: 'model' });
  });

  it('reads period=today, and an empty hide shows every provider', () => {
    window.localStorage.setItem(USAGE_PREFS_KEY, JSON.stringify({ metric: 'tokens', period: '90d', hiddenProviders: ['openai'] }));
    at('/usage?metric=cost&period=today&hide=');
    expect(renderHook(() => useUsageUrlState()).result.current).toMatchObject({ metric: 'cost', period: 'today', hiddenProviders: [] });
    at('/usage?metric=cost&period=today');
    expect(renderHook(() => useUsageUrlState()).result.current.hiddenProviders).toEqual(['openai']);
  });

  it('writes the URL with replaceState and stores the prefs', () => {
    at('/usage');
    const before = window.history.length;
    const { result } = renderHook(() => useUsageUrlState());
    act(() => result.current.update({ metric: 'cost', period: '24h', hiddenProviders: ['openai'] }));
    expect(window.location.search).toBe('?metric=cost&period=24h&hide=openai');
    expect(window.history.length).toBe(before);
    expect(JSON.parse(window.localStorage.getItem(USAGE_PREFS_KEY)!)).toEqual({ metric: 'cost', period: '24h', hiddenProviders: ['openai'] });
  });

  it('re-reads the URL on popstate and reads breakdown and focus', () => {
    at('/usage');
    const { result } = renderHook(() => useUsageUrlState());
    act(() => navigateToUsage('metric=cost&period=90d&breakdown=issue&focus=PAN-123'));
    expect(result.current).toMatchObject({ metric: 'cost', period: '90d', breakdown: 'issue', focus: 'PAN-123' });
  });
});

describe('navigateToUsage', () => {
  it('keeps the query and lands on the usage tab', () => {
    at('/');
    navigateToUsage('metric=cost&period=7d');
    expect(window.location.pathname).toBe('/usage');
    expect(window.location.search).toBe('?metric=cost&period=7d');
    expect(getTabFromPath()).toBe('usage');
  });
});
