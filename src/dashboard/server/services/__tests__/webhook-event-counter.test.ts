/** PAN-6889: one log line a minute for accepted webhook deliveries. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetWebhookEventCounterForTests, countWebhookEvent } from '../webhook-event-counter.js';

function count(times: number, event: string, repository: string): void {
  for (let i = 0; i < times; i++) countWebhookEvent(event, repository);
}

describe('countWebhookEvent', () => {
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    _resetWebhookEventCounterForTests();
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    log.mockRestore();
    vi.useRealTimers();
  });

  it('prints one line for the minute that ended when the next event arrives', () => {
    count(4, 'check_suite', 'eltmon/overdeck');
    count(38, 'check_run', 'eltmon/overdeck');
    vi.advanceTimersByTime(59_999);
    count(1, 'check_run', 'eltmon/overdeck');
    expect(log).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    count(1, 'push', 'eltmon/overdeck');
    expect(log.mock.calls).toEqual([['[webhook] 43 events in 60s: eltmon/overdeck check_run=39, check_suite=4']]);
  });

  it('separates repositories with a semicolon, busiest first, ties by name', () => {
    count(1, 'status', 'acme/web');
    count(1, 'push', 'acme/web');
    count(2, 'check_run', 'acme/api');
    count(3, 'check_run', 'eltmon/overdeck');
    vi.advanceTimersByTime(60_000);
    count(1, 'push', 'acme/web');
    expect(log.mock.calls).toEqual([
      ['[webhook] 7 events in 60s: eltmon/overdeck check_run=3; acme/api check_run=2; acme/web push=1, status=1'],
    ]);
  });

  it('prints nothing while no event arrives, and starts the next count at zero', () => {
    count(2, 'check_run', 'eltmon/overdeck');
    vi.advanceTimersByTime(3_600_000);
    expect(log).not.toHaveBeenCalled();

    count(1, 'push', 'eltmon/overdeck');
    vi.advanceTimersByTime(60_000);
    count(1, 'push', 'eltmon/overdeck');
    expect(log.mock.calls).toEqual([
      ['[webhook] 2 events in 60s: eltmon/overdeck check_run=2'],
      ['[webhook] 1 events in 60s: eltmon/overdeck push=1'],
    ]);
  });
});
