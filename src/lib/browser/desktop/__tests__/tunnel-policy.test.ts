import { describe, expect, it } from 'vitest';

import type { ManagedPolicy, ManagedPolicyResult } from '../../../policy/managed-policy.js';
import { decidePreviewTunnel, readPreviewTunnelPolicy, type PreviewTunnelConfig } from '../tunnel-policy.js';

// PAN-6050 D-13, D-20: the preview-tunnel switch copies decideCookieImport's order.

const CONFIG_UNSET: PreviewTunnelConfig = { previewTunnel: true, previewTunnelSet: false };
const CONFIG_ON: PreviewTunnelConfig = { previewTunnel: true, previewTunnelSet: true };
const CONFIG_OFF: PreviewTunnelConfig = { previewTunnel: false, previewTunnelSet: true };

function policyWith(value: boolean, locked: boolean): ManagedPolicy {
  return {
    path: '/etc/overdeck/policy.json',
    organization: 'Acme IT',
    supportUrl: 'https://it.acme.example/browser',
    settings: { 'browser.previewTunnel': { value, locked } },
  };
}

const ORGANIZATION_REASON = 'Acme IT turned off the preview tunnel on this machine.';
const CONFIG_REASON = 'The preview tunnel is off. Set browser.desktop.preview_tunnel: true in ~/.overdeck/config.yaml to turn it on.';

describe('decidePreviewTunnel (PAN-6050 D-20)', () => {
  it('1. an invalid policy file refuses (fails closed), naming the file and the reason', () => {
    const invalid: ManagedPolicyResult = { path: '/etc/overdeck/policy.json', invalid: 'schemaVersion must be 1' };
    expect(decidePreviewTunnel(CONFIG_ON, invalid)).toEqual({
      allowed: false,
      locked: true,
      reason: "The preview tunnel is off because the policy file /etc/overdeck/policy.json can't be read: schemaVersion must be 1.",
    });
  });

  it('2. a locked policy value wins over config', () => {
    expect(decidePreviewTunnel(CONFIG_ON, policyWith(false, true))).toEqual({
      allowed: false,
      locked: true,
      reason: ORGANIZATION_REASON,
    });
    expect(decidePreviewTunnel(CONFIG_OFF, policyWith(true, true))).toEqual({ allowed: true, locked: true, reason: null });
  });

  it('3. config wins over an unlocked policy value when it sets the key', () => {
    expect(decidePreviewTunnel(CONFIG_ON, policyWith(false, false))).toEqual({ allowed: true, locked: false, reason: null });
    expect(decidePreviewTunnel(CONFIG_OFF, policyWith(true, false))).toEqual({
      allowed: false,
      locked: false,
      reason: CONFIG_REASON,
    });
  });

  it('4. an unlocked policy value applies only when config does not set the key', () => {
    expect(decidePreviewTunnel(CONFIG_UNSET, policyWith(false, false))).toEqual({
      allowed: false,
      locked: false,
      reason: ORGANIZATION_REASON,
    });
  });

  it('5. otherwise the tunnel is on', () => {
    expect(decidePreviewTunnel(CONFIG_UNSET, null)).toEqual({ allowed: true, locked: false, reason: null });
    expect(decidePreviewTunnel(CONFIG_UNSET, { ...policyWith(true, false), settings: {} })).toEqual({
      allowed: true,
      locked: false,
      reason: null,
    });
  });
});

describe('readPreviewTunnelPolicy', () => {
  it('refuses when the managed policy is invalid, naming its path', async () => {
    const decision = await readPreviewTunnelPolicy({
      config: () => CONFIG_ON,
      readPolicy: async () => ({ path: '/etc/overdeck/policy.json', invalid: 'not valid JSON (x)' }),
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('/etc/overdeck/policy.json');
  });

  it('reads config and policy through its deps', async () => {
    const decision = await readPreviewTunnelPolicy({ config: () => CONFIG_OFF, readPolicy: async () => null });
    expect(decision).toEqual({ allowed: false, locked: false, reason: CONFIG_REASON });
  });
});
