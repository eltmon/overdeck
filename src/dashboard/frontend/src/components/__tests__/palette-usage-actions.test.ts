import { afterEach, describe, expect, it, vi } from 'vitest';

import { usagePaletteActions } from '../palette-usage-actions';

// PAN-6056 WI-23: the Usage page in the command palette.

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('usagePaletteActions', () => {
  it('offers Open Usage and Open Usage: cost in Navigation', () => {
    const actions = usagePaletteActions(vi.fn());
    expect(actions.map((action) => [action.id, action.label, action.group])).toEqual([
      ['open-usage', 'Open Usage', 'Navigation'],
      ['open-usage-cost', 'Open Usage: cost', 'Navigation'],
    ]);
    expect(actions[0]!.keywords).toEqual(expect.arrayContaining(['usage', 'limits', 'cost', 'tokens', 'spend']));
  });

  it('navigates to the usage tab, and to the Cost view', () => {
    const onNavigate = vi.fn();
    const [open, cost] = usagePaletteActions(onNavigate);
    open!.onSelect();
    expect(onNavigate).toHaveBeenCalledWith('usage');
    cost!.onSelect();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/usage?metric=cost');
  });
});
