import { BROWSER_URL_MAX_LENGTH } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { dashboardHandoffConfig, isDashboardUrl, matchDashboardHandoff } from '../dashboard-handoff-match.js';
import type { NavigationPolicyInput } from '../navigation-policy.js';

// PAN-6219 WI-3: a clicked URL hands off only when it is a dashboard URL on the allow-list.

const input: NavigationPolicyInput = {
  trustedOrigins: ['http://localhost:3011', 'https://overdeck.localhost', 'not a url'],
  ports: [3011],
  blockedHosts: ['overdeck.localhost'],
  privateNetwork: 'loopback',
};
const config = dashboardHandoffConfig(input);

describe('dashboardHandoffConfig', () => {
  it('normalizes trusted origins, skips unparseable ones and keeps the blocked hosts', () => {
    expect(config).toEqual({
      origins: ['http://localhost:3011', 'https://overdeck.localhost'],
      hosts: ['overdeck.localhost'],
    });
  });
});

describe('matchDashboardHandoff', () => {
  it.each([
    ['https://overdeck.localhost/bots?connect=hermes', 'hermes'],
    ['http://localhost:3011/bots', null],
    ['https://overdeck.localhost./bots', null],
    ['http://overdeck.localhost:8080/bots', null],
    ['https://OVERDECK.localhost/bots?connect=grok-bot', 'grok-bot'],
  ])('hands off %s', (href, connect) => {
    expect(matchDashboardHandoff(href, config)).toEqual({ route: 'bots', connect });
  });

  it.each([
    ['http://127.0.0.1:3011/bots'],
    ['https://example.com/bots?connect=hermes'],
    ['https://overdeck.localhost/settings'],
    ['https://overdeck.localhost/bots?connect=nope'],
    ['mailto:x@y'],
    ['ftp://overdeck.localhost/bots'],
    ['not a url'],
    [`https://overdeck.localhost/bots?connect=hermes&pad=${'x'.repeat(BROWSER_URL_MAX_LENGTH)}`],
  ])('does not hand off %s', (href) => {
    expect(matchDashboardHandoff(href, config)).toBeNull();
  });
});

describe('isDashboardUrl', () => {
  it('recognizes a trusted origin and a blocked host on any port only over http(s)', () => {
    expect(isDashboardUrl(new URL('http://localhost:3011/anything'), config)).toBe(true);
    expect(isDashboardUrl(new URL('http://overdeck.localhost:9999/'), config)).toBe(true);
    expect(isDashboardUrl(new URL('http://localhost:3012/'), config)).toBe(false);
    expect(isDashboardUrl(new URL('ws://overdeck.localhost/'), config)).toBe(false);
  });
});
