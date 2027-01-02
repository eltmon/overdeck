import { describe, expect, it, vi } from 'vitest';

import {
  DEAD_PROXY,
  applyTabBlocks,
  buildNavigationPolicyInput,
  isBlockedDocument,
  checkAgentUrl,
  hardBlockPatterns,
  navigationPolicyArgs,
  navigationPolicyPac,
  partitionBlockPatterns,
  privateBlockPatterns,
  type NavigationPolicyInput,
} from '../navigation-policy.js';
import { BLOCKED_ADDRESS_MESSAGE, parseNetError } from '../net-errors.js';

// PAN-6042 D-8: no tab may reach the dashboard, supervisor or proxies; agents also stay off private networks.

const SOURCES = {
  env: {},
  trustedOrigins: ['http://localhost:3011', 'http://127.0.0.1:3011', 'http://localhost:3010', 'https://overdeck.localhost', 'https://box.tailnet.ts.net'],
  dashboardPort: 3010,
  dashboardApiPort: 3011,
  traefikDomain: 'overdeck.localhost',
  cliproxyPort: 8317,
  keyProxyPort: 12436,
  privateNetwork: 'loopback' as const,
};

const input = (patch: Partial<NavigationPolicyInput> = {}): NavigationPolicyInput => ({
  ...buildNavigationPolicyInput(SOURCES),
  ...patch,
});

/** A resolver that knows a few names; IP literals are never looked up. */
const lookup = (table: Record<string, readonly string[]> = {}) =>
  vi.fn(async (host: string) => table[host] ?? ['93.184.215.14']);

describe('buildNavigationPolicyInput', () => {
  it('blocks the API port, its supervisor, the dev port, CLIProxy and the key proxy', () => {
    expect(input().ports).toEqual([3010, 3011, 3012, 8317, 12436]);
  });

  it('adds the bound port and its supervisor when the server runs elsewhere', () => {
    expect(buildNavigationPolicyInput({ ...SOURCES, env: { API_PORT: '4011' } }).ports).toEqual([
      3010, 3011, 3012, 4011, 4012, 8317, 12436,
    ]);
  });

  it('blocks the hosts of default-port trusted origins and the Traefik apex', () => {
    expect(input().blockedHosts.sort()).toEqual(['box.tailnet.ts.net', 'overdeck.localhost']);
    expect(buildNavigationPolicyInput({ ...SOURCES, trustedOrigins: [], traefikDomain: 'Overdeck.Localhost.' }).blockedHosts).toEqual([
      'overdeck.localhost',
    ]);
  });
});

describe('checkAgentUrl', () => {
  it.each([
    ['http://127.0.0.1:3011/', 'control_plane'],
    ['http://anything.localhost:3011/', 'control_plane'],
    ['http://[::1]:3012/', 'control_plane'],
    ['http://192.168.1.5:8317/', 'control_plane'],
    ['http://192.168.1.5:3011/', 'control_plane'],
    ['https://overdeck.localhost/', 'control_plane'],
    ['https://OVERDECK.localhost./api/issues', 'control_plane'],
    ['http://localhost:12436/v1', 'control_plane'],
    ['http://169.254.169.254/', 'link_local'],
    ['http://[::ffff:169.254.169.254]/', 'link_local'],
    ['http://metadata.google.internal/', 'link_local'],
    ['http://0.0.0.0:8080/', 'link_local'],
    ['file:///etc/passwd', 'scheme'],
    ['javascript:alert(1)', 'scheme'],
    ['not a url', 'invalid'],
  ])('refuses %s (%s)', async (url, reason) => {
    await expect(checkAgentUrl(url, input(), lookup())).resolves.toEqual({ ok: false, reason });
  });

  it.each(['http://localhost:5173/', 'https://feature-pan-1.overdeck.localhost/', 'https://example.com/', 'about:blank'])(
    'allows %s',
    async (url) => {
      await expect(checkAgentUrl(url, input(), lookup({ localhost: ['127.0.0.1', '::1'] }))).resolves.toMatchObject({ ok: true });
    },
  );

  it('refuses a name that resolves to a private address under loopback, and allows it under all', async () => {
    const resolve = lookup({ 'nas.example': ['10.0.0.5'] });
    await expect(checkAgentUrl('http://nas.example/', input(), resolve)).resolves.toEqual({
      ok: false,
      reason: 'private_network',
    });
    await expect(checkAgentUrl('http://nas.example/', input({ privateNetwork: 'all' }), resolve)).resolves.toMatchObject({
      ok: true,
    });
  });

  it('refuses a name that resolves to a blocked port host or link-local address', async () => {
    await expect(checkAgentUrl('http://evil.example/', input(), lookup({ 'evil.example': ['169.254.169.254'] }))).resolves.toEqual({
      ok: false,
      reason: 'link_local',
    });
  });

  it('blocks loopback and *.localhost only under none', async () => {
    const resolve = lookup({ localhost: ['127.0.0.1'] });
    await expect(checkAgentUrl('http://localhost:5173/', input({ privateNetwork: 'none' }), resolve)).resolves.toEqual({
      ok: false,
      reason: 'private_network',
    });
    await expect(checkAgentUrl('http://app.localhost:5173/', input({ privateNetwork: 'none' }), resolve)).resolves.toMatchObject({
      ok: false,
    });
    await expect(checkAgentUrl('http://printer.local/', input(), resolve)).resolves.toEqual({ ok: false, reason: 'private_network' });
  });
});

describe('block patterns', () => {
  it('lists every blocked port and host in wildcard form', () => {
    const patterns = hardBlockPatterns(input());
    for (const port of [3010, 3011, 3012, 8317, 12436]) expect(patterns).toContain(`*://*:${port}/*`);
    expect(patterns).toContain('*://overdeck.localhost/*');
    expect(patterns).toContain('*://overdeck.localhost./*');
    expect(patterns).toContain('*://169.254.*');
  });

  it('covers 172.16–172.31 and 100.64–100.127 exactly', () => {
    const patterns = privateBlockPatterns('loopback');
    expect(patterns).toContain('*://172.16.*');
    expect(patterns).toContain('*://172.31.*');
    expect(patterns).not.toContain('*://172.32.*');
    expect(patterns).not.toContain('*://172.15.*');
    expect(patterns).toContain('*://100.127.*');
    expect(patterns).not.toContain('*://100.128.*');
    expect(patterns).not.toContain('*://127.*');
    expect(privateBlockPatterns('none')).toContain('*://127.*');
    expect(privateBlockPatterns('all')).toEqual([]);
  });
});

describe('partitionBlockPatterns (PAN-8474)', () => {
  it('gives the agents profile the hard and the private patterns, and every other profile the hard ones', () => {
    expect(partitionBlockPatterns(input(), 'agents')).toEqual([...hardBlockPatterns(input()), ...privateBlockPatterns('loopback')]);
    expect(partitionBlockPatterns(input(), 'default')).toEqual(hardBlockPatterns(input()));
    expect(partitionBlockPatterns(input({ privateNetwork: 'all' }), 'agents')).toEqual(hardBlockPatterns(input()));
  });
});

describe('applyTabBlocks', () => {
  const tab = (agentId: string | null, profileId: string) => {
    const send = vi.fn(async () => ({}));
    return { send, tab: { cdp: { send }, control: { agentId }, profileId } };
  };
  const blockedUrls = (send: ReturnType<typeof vi.fn>) =>
    (send.mock.calls.find(([method]) => method === 'Network.setBlockedURLs')?.[1] as { urls: string[] }).urls;

  it('adds the private patterns while an agent drives a default-profile tab', async () => {
    const assigned = tab('agent-1', 'default');
    await applyTabBlocks(assigned.tab, input());
    expect(assigned.send.mock.calls.map(([method]) => method)).toEqual(['Network.enable', 'Network.setBlockedURLs']);
    expect(blockedUrls(assigned.send)).toEqual([...hardBlockPatterns(input()), ...privateBlockPatterns('loopback')]);

    const free = tab(null, 'default');
    await applyTabBlocks(free.tab, input());
    expect(blockedUrls(free.send)).toEqual(hardBlockPatterns(input()));
  });

  it('answers the document check for redirect hops from the last applied blocks', async () => {
    const free = tab(null, 'default');
    expect(isBlockedDocument(free.tab, 'http://127.0.0.1:3011/')).toBe(false);
    await applyTabBlocks(free.tab, input());
    expect(isBlockedDocument(free.tab, 'http://127.0.0.1:3011/')).toBe(true);
    expect(isBlockedDocument(free.tab, 'http://10.0.0.5/')).toBe(false);
    expect(isBlockedDocument(free.tab, 'https://example.com/')).toBe(false);
    const assigned = tab('agent-1', 'default');
    await applyTabBlocks(assigned.tab, input());
    expect(isBlockedDocument(assigned.tab, 'http://10.0.0.5/')).toBe(true);
  });

  it('leaves the private rule to the PAC in the agents profile', async () => {
    const agents = tab('agent-1', 'agents');
    await applyTabBlocks(agents.tab, input());
    expect(blockedUrls(agents.send)).toEqual(hardBlockPatterns(input()));
  });
});

/** Runs the PAC source with stub PAC builtins; names resolve through `names`. */
function runPac(source: string, names: Record<string, string> = { localhost: '127.0.0.1' }) {
  const toInt = (ip: string) => ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
  const isInNet = (host: string, pattern: string, mask: string) => {
    const ip = /^\d+\.\d+\.\d+\.\d+$/.test(host) ? host : names[host];
    if (!ip) return false;
    return (toInt(ip) & toInt(mask)) >>> 0 === (toInt(pattern) & toInt(mask)) >>> 0;
  };
  const find = new Function('isInNet', `${source}\nreturn FindProxyForURL;`)(isInNet) as (url: string, host: string) => string;
  return (url: string) => {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return find(url, host);
  };
}

describe('navigationPolicyPac', () => {
  it('sends control-plane and link-local requests to the dead proxy and dev servers direct', () => {
    const pac = runPac(navigationPolicyPac(input(), { privateNetwork: true }));
    expect(pac('http://[::ffff:127.0.0.1]:3011/')).toBe(DEAD_PROXY);
    expect(pac('https://overdeck.localhost./')).toBe(DEAD_PROXY);
    expect(pac('ws://localhost:3011/ws/rpc')).toBe(DEAD_PROXY);
    expect(pac('http://169.254.169.254/')).toBe(DEAD_PROXY);
    expect(pac('http://[::ffff:a9fe:a9fe]/')).toBe(DEAD_PROXY);
    expect(pac('http://localhost:5173/')).toBe('DIRECT');
    expect(pac('https://feature-pan-1.overdeck.localhost/')).toBe('DIRECT');
    expect(pac('https://example.com/')).toBe('DIRECT');
  });

  it('applies the private rule only when asked', () => {
    const withPrivate = runPac(navigationPolicyPac(input(), { privateNetwork: true }));
    const without = runPac(navigationPolicyPac(input(), { privateNetwork: false }));
    for (const url of ['http://10.0.0.5/', 'http://172.20.1.1/', 'http://100.100.1.1/', 'http://printer.local/', 'http://[fd00::1]/']) {
      expect(withPrivate(url)).toBe(DEAD_PROXY);
      expect(without(url)).toBe('DIRECT');
    }
    expect(withPrivate('http://172.32.0.1/')).toBe('DIRECT');
  });

  it('resolves names for the address ranges, and blocks loopback under none', () => {
    const named = runPac(navigationPolicyPac(input(), { privateNetwork: true }), { 'nas.example': '192.168.1.9', localhost: '127.0.0.1' });
    expect(named('http://nas.example/')).toBe(DEAD_PROXY);
    const none = runPac(navigationPolicyPac(input({ privateNetwork: 'none' }), { privateNetwork: true }));
    expect(none('http://localhost:5173/')).toBe(DEAD_PROXY);
    expect(none('http://127.0.0.1:5173/')).toBe(DEAD_PROXY);
    expect(none('http://app.localhost:5173/')).toBe(DEAD_PROXY);
  });

  it('becomes launch arguments with a data: PAC URL and the loopback bypass removed', () => {
    const [pacArg, bypass] = navigationPolicyArgs(input(), { privateNetwork: false });
    expect(bypass).toBe('--proxy-bypass-list=<-loopback>');
    const prefix = '--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,';
    expect(pacArg!.startsWith(prefix)).toBe(true);
    expect(Buffer.from(pacArg!.slice(prefix.length), 'base64').toString('utf8')).toBe(
      navigationPolicyPac(input(), { privateNetwork: false }),
    );
  });
});

describe('net errors of blocked requests', () => {
  it('maps both block errors to the block message', () => {
    expect(parseNetError('net::ERR_BLOCKED_BY_CLIENT')).toEqual({ code: -20, description: BLOCKED_ADDRESS_MESSAGE });
    expect(parseNetError('net::ERR_PROXY_CONNECTION_FAILED')).toEqual({ code: -130, description: BLOCKED_ADDRESS_MESSAGE });
    expect(parseNetError('net::ERR_CONNECTION_REFUSED')).toEqual({ code: -102, description: 'ERR_CONNECTION_REFUSED' });
  });
});
