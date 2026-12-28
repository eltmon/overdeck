import type { NetworkStatus } from '@overdeck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LATE_MS, networkNotice, OVERDUE_MS, SHOW_AGE_MS } from './networkStatus';

const NOW = new Date(2026, 11, 25, 14, 45).getTime();
const at = (hour: number, minute: number) => new Date(2026, 11, 25, hour, minute).getTime();
const MINUTE = 60_000;

const status = (over: Partial<NetworkStatus> = {}): NetworkStatus => ({
  dataMode: { setting: 'auto', low: false, reason: null },
  outages: [],
  gitHub: { lastPulseAt: NOW - MINUTE, nextPulseAt: NOW + 4 * MINUTE, failure: null, repositories: {} },
  held: null,
  ...over,
});
const gitHub = (over: Partial<NonNullable<NetworkStatus['gitHub']>>) => ({ ...status().gitHub!, ...over });
const outage = (host: string, since: number) => ({ host, since, retryAt: NOW + MINUTE });
const low = { setting: 'auto', low: true, reason: 'iPhone hotspot' } as const;
const text = (over: Partial<NetworkStatus>) => networkNotice(status(over), NOW)?.text;

describe('networkNotice (PAN-7396)', () => {
  it('says nothing while all is normal, also between two reads far apart', () => {
    expect(networkNotice(status(), NOW)).toBeNull();
    expect(networkNotice(status({ gitHub: null }), NOW)).toBeNull();
    expect(networkNotice(status({ gitHub: gitHub({ lastPulseAt: NOW - 30 * MINUTE }) }), NOW)).toBeNull();
    // Just started: the first read is on its way.
    expect(networkNotice(status({ gitHub: gitHub({ lastPulseAt: null }) }), NOW)).toBeNull();
    // One read that failed is not news yet.
    expect(networkNotice(status({ gitHub: gitHub({ failure: { reason: 'HTTP 504', since: NOW } }) }), NOW)).toBeNull();
  });

  it('says since when it is offline, and how old the GitHub data is', () => {
    const outages = [outage('api.github.com', at(14, 5))];
    expect(text({ outages, gitHub: gitHub({ lastPulseAt: at(14, 3) }) })).toBe('Offline since 14:05 · GitHub data 42 min old');
    expect(text({ outages, gitHub: gitHub({ lastPulseAt: NOW - SHOW_AGE_MS + 1 }) })).toBe('Offline since 14:05');
    expect(text({ outages, gitHub: gitHub({ lastPulseAt: null }) })).toBe('Offline since 14:05 · GitHub data from before the start');
    expect(text({ outages, gitHub: gitHub({ lastPulseAt: null, savedAt: at(12, 40) }) })).toBe('Offline since 14:05 · GitHub data 2 h old');
  });

  // PAN-7475: the bar has no room for a day and a time.
  describe.each(['UTC', 'America/New_York', 'Asia/Kolkata'])('across midnight in %s', (zone) => {
    afterEach(() => { vi.unstubAllEnvs(); });
    const HOUR = 60 * MINUTE;
    const night = () => {
      vi.stubEnv('TZ', zone);
      return new Date(2026, 11, 27, 0, 20).getTime();
    };
    const since = (now: number, ago: number, host = 'api.github.com') =>
      networkNotice(status({ outages: [outage(host, now - ago)], gitHub: gitHub({ lastPulseAt: now - MINUTE }) }), now)!;

    it('says the time alone until the outage is a day old, and then the day alone', () => {
      const now = night();
      expect(since(now, 10 * MINUTE).text).toBe('Offline since 00:10');
      expect(since(now, 42 * MINUTE).text).toBe('Offline since 23:38');
      expect(since(now, 24 * HOUR - MINUTE).text).toBe('Offline since 00:21');
      expect(since(now, 24 * HOUR).text).toMatch(/^Offline since (?:Dec 26|26 Dec|26\.? .+)$/);
      expect(since(now, 42 * MINUTE, 'gitlab.com').text).toBe('gitlab.com not reachable since 23:38');
    });

    it('says the day and the time in the tooltip', () => {
      const now = night();
      expect(since(now, 42 * MINUTE).detail).toMatch(/since .*26.*, 23:38\./);
      expect(since(now, 10 * MINUTE).detail).toContain('since 00:10.');
    });
  });

  it('says why data is saved; while offline, that is only in the tooltip', () => {
    expect(text({ dataMode: low })).toBe('Low data: iPhone hotspot');
    // It reads less often on purpose: the age is in the tooltip, and beside the reason only when the next read is late (PAN-7683).
    const between = networkNotice(status({ dataMode: low, gitHub: gitHub({ lastPulseAt: NOW - 180 * MINUTE }) }), NOW)!;
    expect(between.text).toBe('Low data: iPhone hotspot');
    expect(between.detail).toContain('GitHub was last read at');
    expect(text({ dataMode: low, gitHub: gitHub({ lastPulseAt: NOW - 40 * MINUTE, nextPulseAt: NOW - LATE_MS }) })).toBe('Low data: iPhone hotspot · GitHub data 40 min old');
    const both = networkNotice(status({ dataMode: low, outages: [outage('api.github.com', at(14, 42))] }), NOW)!;
    expect(both.text).toBe('Offline since 14:42');
    expect(both.detail).toContain('iPhone hotspot');
  });

  it('names another host that does not answer, without calling the machine offline', () => {
    expect(text({ outages: [outage('gitlab.com', at(14, 5))] })).toBe('gitlab.com not reachable since 14:05');
  });

  it('says when GitHub answers with errors, or is not read for longer than normal', () => {
    const notice = networkNotice(status({ gitHub: gitHub({ lastPulseAt: NOW - 20 * MINUTE, failure: { reason: 'HTTP 504', since: at(14, 30) } }) }), NOW)!;
    expect(notice.text).toBe('GitHub data 20 min old');
    expect(notice.detail).toContain('The last read failed: HTTP 504.');
  });

  it('without a failure, says so only when the next read is late too (PAN-7683)', () => {
    const read = (minutesAgo: number, nextPulseAt: number | null) => text({ gitHub: gitHub({ lastPulseAt: NOW - minutesAgo * MINUTE, nextPulseAt }) });
    expect(read(40, NOW - LATE_MS)).toBe('GitHub data 40 min old');
    expect(read(40, NOW - LATE_MS + 1)).toBeUndefined();
    // Only quiet repositories: the next read is hours away.
    expect(read(180, NOW + 60 * MINUTE)).toBeUndefined();
    expect(read(180, null)).toBeUndefined();
    expect(networkNotice(status({ gitHub: gitHub({ lastPulseAt: NOW - OVERDUE_MS + 1, nextPulseAt: NOW - 30 * MINUTE }) }), NOW)).toBeNull();
  });
});
