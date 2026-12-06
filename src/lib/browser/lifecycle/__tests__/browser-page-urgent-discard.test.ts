import { describe, expect, it, vi } from 'vitest';

import { createBrowserPageUrgentDiscard, type SystemMemoryLevel } from '../browser-page-urgent-discard.js';

const MIN = 60_000;

describe('urgent discard (PAN-6037)', () => {
  const make = (level: SystemMemoryLevel, ready = true) => {
    const now = 100 * MIN;
    const dispatch = vi.fn();
    const urgent = createBrowserPageUrgentDiscard<string>({
      now: () => now,
      memoryLevel: () => level,
      ready: () => ready,
      dispatch,
    });
    urgent.set('hidden-12', 'b', now - 12 * MIN);
    urgent.set('hidden-15', 'a', now - 15 * MIN);
    return { urgent, dispatch };
  };

  it('frees only the page hidden longest, once per sample, under critical pressure', () => {
    const { urgent, dispatch } = make('critical');
    urgent.sample();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith('hidden-15', 'a');
  });

  it('frees nothing when memory is not critical or a free is in flight', () => {
    const moderate = make('moderate');
    moderate.urgent.sample();
    expect(moderate.dispatch).not.toHaveBeenCalled();
    const busy = make('critical', false);
    busy.urgent.sample();
    expect(busy.dispatch).not.toHaveBeenCalled();
  });

  it('never frees a page hidden under 10 minutes', () => {
    const dispatch = vi.fn();
    const urgent = createBrowserPageUrgentDiscard<string>({
      now: () => 100 * MIN,
      memoryLevel: () => 'critical',
      ready: () => true,
      dispatch,
    });
    urgent.set('recent', 'r', 100 * MIN - 9 * MIN);
    urgent.sample();
    expect(dispatch).not.toHaveBeenCalled();
  });
});
