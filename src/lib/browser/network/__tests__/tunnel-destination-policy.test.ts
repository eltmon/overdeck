import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetOwnAddressesForTests,
  dnsFailedMessage,
  inetAtonIPv4,
  LINK_LOCAL_MESSAGE,
  ownListenerMessage,
  PRIVATE_NETWORK_MESSAGE,
  resolveTunnelDestination,
  type TunnelDestinationPolicyDeps,
} from '../tunnel-destination-policy.js';
import { parseTunnelAnswer, parseTunnelDestination } from '../tunnel-protocol.js';

// PAN-6047 WI-10 (§5.4, D-8, D-9): the owner's destination policy.

const DASHBOARD = 3011;
const LAN_IP = '192.168.7.20';

const deps = (overrides: Partial<TunnelDestinationPolicyDeps> = {}): TunnelDestinationPolicyDeps => ({
  refusedPorts: async () => new Set([3010, DASHBOARD]),
  lookup: async (host) => {
    if (host === 'localhost') return [{ address: '127.0.0.1', family: 4 }];
    if (host === 'two.test') return [{ address: '169.254.10.10', family: 4 }, { address: '93.184.216.34', family: 4 }];
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  },
  interfaces: () => ({ eth0: [{ address: LAN_IP, family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '', cidr: null }] }),
  ...overrides,
});

const check = (host: string, port = 3000, privateNetwork: 'all' | 'loopback' | 'none' = 'all', extra: Partial<TunnelDestinationPolicyDeps> = {}) =>
  resolveTunnelDestination({ host, port, privateNetwork }, deps(extra));

beforeEach(() => _resetOwnAddressesForTests());

describe('resolveTunnelDestination', () => {
  it('answers the first allowed address and the rest of the lookup as fallbacks', async () => {
    const lookup = async () => [{ address: '::1', family: 6 }, { address: '169.254.1.1', family: 4 }, { address: '127.0.0.1', family: 4 }];
    expect(await check('localhost', 5173, 'loopback', { lookup })).toEqual({ ok: true, address: '::1', family: 6, fallbacks: [{ address: '127.0.0.1', family: 4 }] });
  });

  it.each(['169.254.169.254', 'metadata.google.internal', '2852039166', '[fd00:ec2::254]', 'METADATA.GOOGLE.INTERNAL.'])(
    'blocks the metadata or link-local destination %s',
    async (host) => {
      expect(await check(host, 80)).toEqual({ ok: false, code: 'destination_blocked', message: LINK_LOCAL_MESSAGE });
    },
  );

  it("blocks Overdeck's own ports on localhost, loopback, unspecified and this machine's LAN address", async () => {
    for (const host of ['localhost', '127.0.0.1', '0.0.0.0', '[::1]', LAN_IP]) {
      expect(await check(host, DASHBOARD), host).toEqual({ ok: false, code: 'destination_blocked', message: ownListenerMessage(DASHBOARD) });
    }
    expect(ownListenerMessage(DASHBOARD)).toBe("Port 3011 is one of Overdeck's own ports on this machine.");
    // Another machine's address on the same port is not this machine's listener.
    expect(await check('192.168.7.99', DASHBOARD)).toEqual({ ok: true, address: '192.168.7.99', family: 4 });
  });

  it('with privateNetwork loopback refuses 10.0.0.5 and allows localhost', async () => {
    expect(await check('10.0.0.5', 3000, 'loopback')).toEqual({ ok: false, code: 'destination_blocked', message: PRIVATE_NETWORK_MESSAGE });
    expect(await check('localhost', 3000, 'loopback')).toEqual({ ok: true, address: '127.0.0.1', family: 4 });
    expect(await check('10.0.0.5', 3000, 'all')).toEqual({ ok: true, address: '10.0.0.5', family: 4 });
    expect((await check('localhost', 3000, 'none')).ok).toBe(false);
  });

  it('dials the first allowed address of a name that resolves to several', async () => {
    expect(await check('two.test', 443)).toEqual({ ok: true, address: '93.184.216.34', family: 4 });
  });

  it('answers dns_failed for a name that does not resolve', async () => {
    expect(await check('nowhere.invalid')).toEqual({ ok: false, code: 'dns_failed', message: dnsFailedMessage('nowhere.invalid') });
  });

  it('does not resolve a literal address', async () => {
    const lookup = vi.fn(async () => []);
    expect(await check('93.184.216.34', 80, 'all', { lookup })).toEqual({ ok: true, address: '93.184.216.34', family: 4 });
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('tunnel helpers', () => {
  it('reads inet_aton forms', () => {
    expect(inetAtonIPv4('2852039166')).toBe('169.254.169.254');
    expect(inetAtonIPv4('0xa9.0xfe.0xa9fe')).toBe('169.254.169.254');
    expect(inetAtonIPv4('example')).toBeNull();
  });

  it('parses destination and answer frames', () => {
    expect(parseTunnelDestination('{"v":1,"host":"localhost","port":3000,"privateNetwork":"all"}')).toEqual({
      v: 1,
      host: 'localhost',
      port: 3000,
      privateNetwork: 'all',
    });
    expect(parseTunnelDestination('{"v":2,"host":"x","port":1,"privateNetwork":"all"}')).toBeNull();
    expect(parseTunnelDestination('{"v":1,"host":"x","port":70000,"privateNetwork":"all"}')).toBeNull();
    expect(parseTunnelAnswer('{"ok":true}')).toEqual({ ok: true });
    expect(parseTunnelAnswer('{"ok":false,"code":"dns_failed","message":"m"}')).toEqual({ ok: false, code: 'dns_failed', message: 'm' });
    expect(parseTunnelAnswer('{"ok":false,"code":"nope","message":"m"}')).toBeNull();
  });
});
