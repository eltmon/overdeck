import { describe, expect, it } from 'vitest';

import { hasIpv6DefaultRoute } from '../data-mode.js';

const ZERO = '0'.repeat(32);
const row = (destination: string, prefix: string, gateway: string, device: string): string =>
  `${destination} ${prefix} ${ZERO} 00 ${gateway} 00000258 00000019 00000000 00000003 ${device.padStart(8)}`;

describe('hasIpv6DefaultRoute', () => {
  it('finds a default route on a real link', () => {
    expect(hasIpv6DefaultRoute(row(ZERO, '00', 'fe80000000000000e898eefffef84164', 'wlp4s0'))).toBe(true);
  });

  it('ignores the unreachable default on lo, and routes to one network', () => {
    expect(hasIpv6DefaultRoute([row(ZERO, '00', ZERO, 'lo'), row('fe80' + '0'.repeat(28), '40', ZERO, 'wlp4s0'), ''].join('\n'))).toBe(false);
  });
});
