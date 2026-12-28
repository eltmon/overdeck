import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IssuePrEndpointResponse } from '../../overdeck/pull-requests.js';
import { CLOSED_OUT_LATELY_MS, closedOutLately, forgetClosedOut, noteClosedOut } from '../closed-out-lately.js';

const merged = { issueId: 'PAN-7', pr: { number: 9, mergedAt: '2026-12-28T10:00:00Z' } } as IssuePrEndpointResponse;

describe('the note of a close-out (PAN-7527)', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); forgetClosedOut('PAN-7'); });
  afterEach(() => { vi.useRealTimers(); });

  it('holds the merged pull request for 10 minutes, for its own issue, until it is taken back', () => {
    noteClosedOut('pan-7', merged);
    expect([closedOutLately('PAN-7'), closedOutLately('PAN-70')]).toEqual([merged, null]);
    vi.setSystemTime(Date.now() + CLOSED_OUT_LATELY_MS - 1); // wall-clock-ok: the faked clock
    expect(closedOutLately('PAN-7')).toBe(merged);
    vi.setSystemTime(Date.now() + 1); // wall-clock-ok: the faked clock
    expect(closedOutLately('PAN-7')).toBeNull();

    noteClosedOut('PAN-7', merged);
    forgetClosedOut('pan-7');
    expect(closedOutLately('PAN-7')).toBeNull();
  });

  it('says nothing when the clock was set back', () => {
    noteClosedOut('PAN-7', merged);
    vi.setSystemTime(Date.now() - 60_000); // wall-clock-ok: the faked clock
    expect(closedOutLately('PAN-7')).toBeNull();
  });
});
