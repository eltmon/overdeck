/** PAN-6519: phones hold approve but never record review minutes (PRD non-goal). */
import { describe, expect, it, vi } from 'vitest';

const credential = vi.hoisted(() => ({ current: null as { kind: string } | null }));
vi.mock('../routes/dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../routes/dashboard-auth.js')>()),
  resolveDashboardCredential: () => credential.current,
}));
vi.mock('../channel-peer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../channel-peer.js')>()),
  channelOfRequest: () => null,
}));

import { isPhoneRequest } from '../routes/delivery-metrics.js';

const request = { headers: { authorization: 'Bearer x' } } as unknown as Parameters<typeof isPhoneRequest>[0];

describe('review-activity phone refusal', () => {
  it('recognizes a phone credential and nothing else', () => {
    credential.current = { kind: 'phone' };
    expect(isPhoneRequest(request)).toBe(true);
    credential.current = { kind: 'token' };
    expect(isPhoneRequest(request)).toBe(false);
    credential.current = null;
    expect(isPhoneRequest(request)).toBe(false);
  });
});
