import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startVisiblePoll } from '../visiblePoll';
import { setTabHidden } from '../../test-utils/tabVisibility';

describe('startVisiblePoll (PAN-7177)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { setTabHidden(false); vi.useRealTimers(); });

  it('polls while visible, rests while hidden, and catches up once when shown', () => {
    const poll = vi.fn();
    const stop = startVisiblePoll(poll, 1_000);
    vi.advanceTimersByTime(3_000);
    expect(poll).toHaveBeenCalledTimes(3);

    setTabHidden(true);
    vi.advanceTimersByTime(60_000);
    expect(poll).toHaveBeenCalledTimes(3);

    setTabHidden(false);
    expect(poll).toHaveBeenCalledTimes(4);
    stop();
  });

  it('does not poll on return when no turn was missed, nor after it is stopped', () => {
    const poll = vi.fn();
    const stop = startVisiblePoll(poll, 1_000);
    setTabHidden(true);
    setTabHidden(false);
    expect(poll).not.toHaveBeenCalled();

    setTabHidden(true);
    vi.advanceTimersByTime(1_000);
    stop();
    setTabHidden(false);
    vi.advanceTimersByTime(5_000);
    expect(poll).not.toHaveBeenCalled();
  });
});
