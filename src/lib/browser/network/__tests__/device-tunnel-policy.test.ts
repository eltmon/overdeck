import { describe, expect, it } from 'vitest';

import { deviceTunnelBlockedMessage, isLoopbackAddress, resolveDeviceTunnelDestination } from '../device-tunnel-policy.js';

// PAN-6051 WI-16 (D-11): a phone's tunnel reaches only this machine's loopback.

const DASHBOARD = 3011;
const LABEL = 'workstation';

const deps = (addresses: Record<string, ReadonlyArray<{ address: string; family: number }>> = {}) => ({
  refusedPorts: async () => new Set([DASHBOARD]),
  lookup: async (host: string) => {
    const found = addresses[host];
    if (!found) throw new Error('ENOTFOUND');
    return found;
  },
  machineLabel: async () => LABEL,
});

const blocked = { ok: false, code: 'destination_blocked', message: deviceTunnelBlockedMessage(LABEL) };

describe('isLoopbackAddress', () => {
  it('accepts 127.0.0.0/8, ::1 and IPv4-mapped loopback, and nothing else', () => {
    for (const address of ['127.0.0.1', '127.42.0.9', '::1', '::ffff:127.0.0.1']) expect(isLoopbackAddress(address), address).toBe(true);
    for (const address of ['10.0.0.5', '192.168.1.2', '169.254.169.254', '::', '::ffff:10.0.0.5', 'localhost', '']) {
      expect(isLoopbackAddress(address), address).toBe(false);
    }
  });
});

describe('resolveDeviceTunnelDestination', () => {
  it('dials localhost through its loopback addresses', async () => {
    const result = await resolveDeviceTunnelDestination(
      { host: 'localhost', port: 5173 },
      deps({ localhost: [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }] }),
    );
    expect(result).toEqual({ ok: true, address: '::1', family: 6, fallbacks: [{ address: '127.0.0.1', family: 4 }] });
    expect(await resolveDeviceTunnelDestination({ host: '127.0.0.1', port: 8080 }, deps())).toEqual({ ok: true, address: '127.0.0.1', family: 4 });
  });

  it('blocks a private address, a name resolving to a public address and the metadata address', async () => {
    expect(await resolveDeviceTunnelDestination({ host: '10.0.0.5', port: 80 }, deps())).toEqual(blocked);
    expect(await resolveDeviceTunnelDestination({ host: 'example.com', port: 443 }, deps({ 'example.com': [{ address: '93.184.215.14', family: 4 }] }))).toEqual(blocked);
    expect(await resolveDeviceTunnelDestination({ host: '169.254.169.254', port: 80 }, deps())).toMatchObject({ ok: false, code: 'destination_blocked' });
  });

  it("keeps only the loopback addresses of a name that also resolves elsewhere", async () => {
    const result = await resolveDeviceTunnelDestination(
      { host: 'dev.test', port: 3000 },
      deps({ 'dev.test': [{ address: '192.168.1.20', family: 4 }, { address: '127.0.0.1', family: 4 }] }),
    );
    expect(result).toEqual({ ok: true, address: '127.0.0.1', family: 4 });
  });

  it("blocks Overdeck's own port on localhost", async () => {
    expect(await resolveDeviceTunnelDestination({ host: 'localhost', port: DASHBOARD }, deps())).toMatchObject({ ok: false, code: 'destination_blocked' });
    expect(await resolveDeviceTunnelDestination({ host: '127.0.0.1', port: DASHBOARD }, deps())).toMatchObject({ ok: false, code: 'destination_blocked' });
  });
});
