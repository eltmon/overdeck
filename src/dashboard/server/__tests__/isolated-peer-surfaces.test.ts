/**
 * PAN-6136 D-3/D-4: the peer-rule-free surfaces. Only the health probe, the environment probe
 * and the GitHub webhook skip the peer rule, matched on the gate's cased path; the session
 * mint and the pairing exchange read the mark and never skip it.
 */
import { describe, expect, it } from 'vitest';

import { isPeerRuleFreeSurface, PEER_RULE_FREE_SURFACES } from '../isolated-peer.js';
import { REMOTE_GATE_ALLOWLIST } from '../remote-request-gate.js';

describe('peer-rule-free surfaces', () => {
  it('matches the three free surfaces, with or without a query string', () => {
    expect(isPeerRuleFreeSurface('GET', '/api/health')).toBe(true);
    expect(isPeerRuleFreeSurface('GET', '/api/health?x=1')).toBe(true);
    expect(isPeerRuleFreeSurface('POST', '/api/webhooks/github')).toBe(true);
    expect(isPeerRuleFreeSurface('GET', '/api/environment')).toBe(true);
  });

  it('does not match the session mint, pairing, a wrong method, an upper-case path or a dot-segment path', () => {
    expect(isPeerRuleFreeSurface('POST', '/api/dashboard/session')).toBe(false);
    expect(isPeerRuleFreeSurface('OPTIONS', '/api/dashboard/session')).toBe(false);
    expect(isPeerRuleFreeSurface('POST', '/api/pairing/exchange')).toBe(false);
    expect(isPeerRuleFreeSurface('POST', '/api/health')).toBe(false);
    expect(isPeerRuleFreeSurface('GET', '/API/HEALTH')).toBe(false);
    expect(isPeerRuleFreeSurface('GET', '/api/health/../dashboard/session')).toBe(false);
  });

  it('lists only surfaces that are on the remote gate allowlist', () => {
    for (const surface of PEER_RULE_FREE_SURFACES) expect(REMOTE_GATE_ALLOWLIST.has(surface)).toBe(true);
  });
});
