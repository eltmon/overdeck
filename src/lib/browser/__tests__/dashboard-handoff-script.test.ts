import vm from 'node:vm';

import { BOT_PLATFORM_IDS, BROWSER_URL_MAX_LENGTH, DASHBOARD_HANDOFF_BOTS_PATH } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { dashboardHandoffConfig, matchDashboardHandoff } from '../dashboard-handoff-match.js';
import {
  DASHBOARD_HANDOFF_BINDING,
  DASHBOARD_HANDOFF_MATCH_BODY,
  dashboardHandoffScript,
} from '../dashboard-handoff-script.js';

// PAN-6219 WI-4 (NFR-2): the page script and the host's matcher accept exactly the same URLs.

const config = dashboardHandoffConfig({
  trustedOrigins: ['http://localhost:3011', 'https://overdeck.localhost'],
  ports: [3011],
  blockedHosts: ['overdeck.localhost'],
  privateNetwork: 'loopback',
});
const scriptConfig = {
  ...config,
  path: DASHBOARD_HANDOFF_BOTS_PATH,
  platforms: BOT_PLATFORM_IDS,
  urlMax: BROWSER_URL_MAX_LENGTH,
};
// The test builds the page matcher the way the page script inlines it; the page itself never uses new Function.
const pageMatch = new Function('config', 'href', DASHBOARD_HANDOFF_MATCH_BODY) as (
  config: typeof scriptConfig,
  href: string,
) => boolean;

const SHARED_TABLE: ReadonlyArray<readonly [string, boolean]> = [
  ['https://overdeck.localhost/bots', true],
  ['https://overdeck.localhost/bots?connect=hermes', true],
  ...BOT_PLATFORM_IDS.map((id) => [`https://overdeck.localhost/bots?connect=${id}`, true] as const),
  ['http://localhost:3011/bots', true],
  ['https://overdeck.localhost./bots', true],
  ['http://overdeck.localhost:8080/bots', true],
  ['https://[::1]/bots', false],
  ['https://overdeck.localhost/bots?connect=telegram', false],
  ['https://overdeck.localhost/bots?connect=', false],
  ['https://overdeck.localhost/bots?connect=hermes&connect=claude', false],
  ['https://overdeck.localhost/bots?other=1', false],
  ['https://overdeck.localhost/bots?connect=hermes&x=1', false],
  ['https://overdeck.localhost/bots#x', false],
  ['https://overdeck.localhost/bots/', false],
  ['https://overdeck.localhost/BOTS', false],
  ['https://overdeck.localhost/settings', false],
  ['http://127.0.0.1:3011/bots', false],
  ['https://example.com/bots?connect=hermes', false],
  ['https://overdeck.localhost/bots?connect=nope', false],
  ['mailto:x@y', false],
  ['javascript:void(0)', false],
  ['not a url', false],
  [`https://overdeck.localhost/bots?connect=hermes#${'x'.repeat(BROWSER_URL_MAX_LENGTH)}`, false],
];

describe('dashboard hand-off page matcher', () => {
  it('has at least 15 rows', () => {
    expect(SHARED_TABLE.length).toBeGreaterThanOrEqual(15);
  });

  it.each(SHARED_TABLE)('%s → %s in both matchers', (href, expected) => {
    expect(pageMatch(scriptConfig, href)).toBe(expected);
    expect(matchDashboardHandoff(href, config) !== null).toBe(expected);
  });
});

describe('dashboardHandoffScript', () => {
  const source = dashboardHandoffScript(config);

  it('parses as a script', () => {
    expect(() => new vm.Script(source)).not.toThrow();
  });

  it('embeds the config and the binding name', () => {
    expect(source).toContain(JSON.stringify(config.origins));
    expect(source).toContain(JSON.stringify(config.hosts));
    expect(source).toContain(DASHBOARD_HANDOFF_BINDING);
  });

  it('uses no eval and no new Function', () => {
    expect(source).not.toContain('eval(');
    expect(source).not.toContain('new Function');
  });
});
