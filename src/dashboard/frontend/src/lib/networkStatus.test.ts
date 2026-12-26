import type { NetworkStatus } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';
import { networkNotice, OVERDUE_MS, SHOW_AGE_MS } from './networkStatus';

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

  it('names the day of an outage that did not begin today', () => {
    const since = new Date(2026, 11, 24, 22, 10).getTime();
    expect(text({ outages: [outage('api.github.com', since)], gitHub: gitHub({ lastPulseAt: since }) })).toMatch(/^Offline since .*24.*, 22:10 · GitHub data 16 h old$/);
  });

  it('says why data is saved; while offline, that is only in the tooltip', () => {
    expect(text({ dataMode: low })).toBe('Low data: iPhone hotspot');
    expect(text({ dataMode: low, gitHub: gitHub({ lastPulseAt: NOW - 12 * MINUTE }) })).toBe('Low data: iPhone hotspot · GitHub data 12 min old');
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
    expect(text({ gitHub: gitHub({ lastPulseAt: NOW - OVERDUE_MS }) })).toBe('GitHub data 35 min old');
  });
});
