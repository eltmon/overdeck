import { afterEach, describe, expect, it } from 'vitest';

import { isExperimentalTab } from '../lib/experimentalFeatures';
import type { Tab } from '../components/Header';
import { getTabFromPath, normalizeCurrentRoute } from './routes';

// PAN-6056 WI-22: /costs redirects to the Usage page's Cost view.

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('legacy redirects', () => {
  it('rewrites /costs to /usage?metric=cost and lands on the usage tab', () => {
    window.history.replaceState(null, '', '/costs');
    normalizeCurrentRoute();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/usage?metric=cost');
    expect(getTabFromPath()).toBe('usage');
  });

  it('leaves other paths alone', () => {
    window.history.replaceState(null, '', '/board?x=1');
    normalizeCurrentRoute();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/board?x=1');
  });

  it('keeps Usage out of the experimental tabs', () => {
    expect(isExperimentalTab('usage')).toBe(false);
    expect(isExperimentalTab('costs' as Tab)).toBe(false);
  });
});
