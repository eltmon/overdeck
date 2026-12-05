import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { PLAN_USAGE_PREFS_KEY, usePlanUsagePrefs } from '../usePlanUsagePrefs';

// PAN-6054 D-5: display prefs in localStorage, shared by every subscriber.

afterEach(() => {
  window.localStorage.removeItem(PLAN_USAGE_PREFS_KEY);
});

describe('usePlanUsagePrefs', () => {
  it('defaults, writes localStorage and updates every subscriber', () => {
    const first = renderHook(() => usePlanUsagePrefs());
    const second = renderHook(() => usePlanUsagePrefs());
    expect(first.result.current[0]).toEqual({ unit: 'used', mode: 'compact', hidden: [], composerReadout: true });

    act(() => first.result.current[1]({ unit: 'left', hidden: ['codex'] }));

    expect(JSON.parse(window.localStorage.getItem(PLAN_USAGE_PREFS_KEY)!)).toEqual({ unit: 'left', mode: 'compact', hidden: ['codex'], composerReadout: true });
    expect(second.result.current[0].unit).toBe('left');
    expect(second.result.current[0].hidden).toEqual(['codex']);
  });

  it('follows a change made in another tab', () => {
    const { result } = renderHook(() => usePlanUsagePrefs());
    act(() => {
      window.localStorage.setItem(PLAN_USAGE_PREFS_KEY, JSON.stringify({ unit: 'used', mode: 'detailed', hidden: [] }));
      window.dispatchEvent(new StorageEvent('storage', { key: PLAN_USAGE_PREFS_KEY }));
    });
    expect(result.current[0].mode).toBe('detailed');
  });
});
