/** PAN-6264 WI-10: `pan notifications status|pause|resume`. */
import { describe, expect, it, vi } from 'vitest';
import type { NotificationPauseStatus } from '@overdeck/contracts';

import { DashboardUnreachableError } from '../../../src/cli/commands/dashboard-call.js';
import {
  NOTIFICATIONS_NOT_RUNNING,
  nextLocalTime,
  parsePauseDuration,
  runNotificationsPause,
  runNotificationsResume,
  runNotificationsStatus,
  type NotificationsDeps,
} from '../../../src/cli/commands/notifications.js';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');

function deps(call: NotificationsDeps['call'], now = NOW): NotificationsDeps & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { call, stdout: (text) => out.push(text), stderr: (text) => err.push(text), now: () => now, out, err };
}

describe('parsePauseDuration', () => {
  it('parses 1h as now + 1 h', () => {
    expect(parsePauseDuration('1h', NOW)).toBe(new Date(NOW + 3_600_000).toISOString());
  });

  it('rejects 0h', () => {
    expect(() => parsePauseDuration('0h', NOW)).toThrow('--for takes a duration such as 30m, 1h or 2d, at most 31d');
  });

  it('rejects 40d (over 31 days)', () => {
    expect(() => parsePauseDuration('40d', NOW)).toThrow('--for takes a duration such as 30m, 1h or 2d, at most 31d');
  });

  it('rejects a malformed value', () => {
    expect(() => parsePauseDuration('1x', NOW)).toThrow('--for takes a duration such as 30m, 1h or 2d, at most 31d');
  });
});

describe('nextLocalTime', () => {
  it('at 23:00, 08:00 resolves to the next day', () => {
    const now = new Date(2026, 11, 5, 23, 0, 0, 0);
    const until = new Date(nextLocalTime('08:00', now));
    expect(until.getDate()).toBe(6);
    expect(until.getHours()).toBe(8);
  });

  it('at 07:00, 08:00 resolves to the same day', () => {
    const now = new Date(2026, 11, 5, 7, 0, 0, 0);
    const until = new Date(nextLocalTime('08:00', now));
    expect(until.getDate()).toBe(5);
    expect(until.getHours()).toBe(8);
  });

  it('rejects a malformed time', () => {
    expect(() => nextLocalTime('25:00', new Date(NOW))).toThrow('--until takes a 24-hour time such as 08:00');
  });
});

describe('pan notifications pause', () => {
  it('--for 1h posts until = now + 1 h', async () => {
    const until = new Date(NOW + 3_600_000).toISOString();
    const call = vi.fn(async () => ({ status: 200, json: { paused: true, until } satisfies NotificationPauseStatus }));
    const d = deps(call);

    expect(await runNotificationsPause({ for: '1h' }, d)).toBe(0);
    expect(call).toHaveBeenCalledWith('POST', { paused: true, until });
    expect(d.out.join('\n')).toContain('Notifications paused until');
  });

  it('--for and --until together exits 1 without calling the dashboard', async () => {
    const call = vi.fn();
    const d = deps(call);

    expect(await runNotificationsPause({ for: '1h', until: '08:00' }, d)).toBe(1);
    expect(call).not.toHaveBeenCalled();
    expect(d.err).toEqual(['Use --for or --until, not both.']);
  });

  it('--for 0h exits 1 without calling the dashboard', async () => {
    const call = vi.fn();
    const d = deps(call);

    expect(await runNotificationsPause({ for: '0h' }, d)).toBe(1);
    expect(call).not.toHaveBeenCalled();
    expect(d.err).toEqual(['--for takes a duration such as 30m, 1h or 2d, at most 31d']);
  });

  it('--for 40d exits 1 without calling the dashboard', async () => {
    const call = vi.fn();
    const d = deps(call);

    expect(await runNotificationsPause({ for: '40d' }, d)).toBe(1);
    expect(call).not.toHaveBeenCalled();
    expect(d.err).toEqual(['--for takes a duration such as 30m, 1h or 2d, at most 31d']);
  });

  it('neither --for nor --until pauses until resumed', async () => {
    const call = vi.fn(async () => ({ status: 200, json: { paused: true, until: null } satisfies NotificationPauseStatus }));
    const d = deps(call);

    expect(await runNotificationsPause({}, d)).toBe(0);
    expect(call).toHaveBeenCalledWith('POST', { paused: true, until: null });
    expect(d.out).toEqual(['Notifications paused until you resume them (pan notifications resume).']);
  });

  it('--json prints the route body unchanged', async () => {
    const body: NotificationPauseStatus = { paused: true, until: null };
    const call = vi.fn(async () => ({ status: 200, json: body }));
    const d = deps(call);

    expect(await runNotificationsPause({ json: true }, d)).toBe(0);
    expect(JSON.parse(d.out.join('\n'))).toEqual(body);
  });

  it('an unreachable dashboard prints the pan up message and exits 1', async () => {
    const call = vi.fn(async () => { throw new DashboardUnreachableError('boom'); });
    const d = deps(call);

    expect(await runNotificationsPause({}, d)).toBe(1);
    expect(d.err).toEqual([NOTIFICATIONS_NOT_RUNNING]);
  });

  it('a non-2xx answer prints the error text and exits 1', async () => {
    const call = vi.fn(async () => ({ status: 400, json: { error: 'until must be in the future' } }));
    const d = deps(call);

    expect(await runNotificationsPause({ until: '08:00' }, d)).toBe(1);
    expect(d.err).toEqual(['until must be in the future']);
  });
});

describe('pan notifications resume', () => {
  it('posts { paused: false } and prints "Notifications resumed."', async () => {
    const call = vi.fn(async () => ({ status: 200, json: { paused: false, until: null } satisfies NotificationPauseStatus }));
    const d = deps(call);

    expect(await runNotificationsResume({}, d)).toBe(0);
    expect(call).toHaveBeenCalledWith('POST', { paused: false });
    expect(d.out).toEqual(['Notifications resumed.']);
  });
});

describe('pan notifications status', () => {
  it('prints "Notifications are on." when not paused', async () => {
    const call = vi.fn(async () => ({ status: 200, json: { paused: false, until: null } satisfies NotificationPauseStatus }));
    const d = deps(call);

    expect(await runNotificationsStatus({}, d)).toBe(0);
    expect(call).toHaveBeenCalledWith('GET', undefined);
    expect(d.out).toEqual(['Notifications are on.']);
  });

  it('prints the same paused line as pause when paused', async () => {
    const until = new Date(NOW + 3_600_000).toISOString();
    const call = vi.fn(async () => ({ status: 200, json: { paused: true, until } satisfies NotificationPauseStatus }));
    const d = deps(call);

    expect(await runNotificationsStatus({}, d)).toBe(0);
    expect(d.out.join('\n')).toContain('Notifications paused until');
  });
});
