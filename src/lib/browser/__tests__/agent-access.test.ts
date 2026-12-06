import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER, type NormalizedBrowserAgentAccess } from '../../config-yaml/browser.js';
import type { ManagedPolicyResult } from '../../policy/managed-policy.js';
import { isAgentBrowserAccessAllowed } from '../agent-access.js';

// PAN-6042 D-11/D-12: the agent browser access gate — policy lock, project override, global switch.

const config = (patch: Partial<NormalizedBrowserAgentAccess> = {}) => (): NormalizedBrowserAgentAccess => ({
  ...DEFAULT_NORMALIZED_BROWSER.agentAccess,
  ...patch,
});

const policy = (agentAccess: { value: boolean; locked: boolean } | undefined): (() => Promise<ManagedPolicyResult>) =>
  async () => ({
    path: '/etc/overdeck/policy.json',
    organization: 'Acme IT',
    supportUrl: null,
    settings: agentAccess === undefined ? {} : { 'browser.agentAccess': agentAccess },
  });

const noPolicy = async () => null;
const agent = (projectKey: string | null) => ({ kind: 'agent' as const, projectKey });

describe('isAgentBrowserAccessAllowed', () => {
  it('allows agents by default', async () => {
    await expect(isAgentBrowserAccessAllowed(agent('acme'), { config: config(), readPolicy: noPolicy })).resolves.toEqual({
      allowed: true,
    });
  });

  it('lets a project override beat the global switch, both ways', async () => {
    const deps = { config: config({ enabled: true, enabledSet: true, projects: { acme: false } }), readPolicy: noPolicy };
    const refused = await isAgentBrowserAccessAllowed(agent('acme'), deps);
    expect(refused).toEqual({
      allowed: false,
      code: 'browser_use_disabled',
      message: 'Browser use is turned off for acme by the operator. Do not retry; use your own Playwright or curl instead.',
    });
    await expect(isAgentBrowserAccessAllowed(agent('other'), deps)).resolves.toEqual({ allowed: true });

    const onForOne = { config: config({ enabled: false, enabledSet: true, projects: { acme: true } }), readPolicy: noPolicy };
    await expect(isAgentBrowserAccessAllowed(agent('acme'), onForOne)).resolves.toEqual({ allowed: true });
    await expect(isAgentBrowserAccessAllowed(agent('other'), onForOne)).resolves.toMatchObject({ allowed: false });
    await expect(isAgentBrowserAccessAllowed(agent(null), onForOne)).resolves.toMatchObject({ allowed: false });
  });

  it('lets a locked policy beat config and project overrides', async () => {
    const lockedOn = { config: config({ enabled: false, enabledSet: true, projects: { acme: false } }), readPolicy: policy({ value: true, locked: true }) };
    await expect(isAgentBrowserAccessAllowed(agent('acme'), lockedOn)).resolves.toEqual({ allowed: true });

    const lockedOff = { config: config({ enabled: true, enabledSet: true, projects: { acme: true } }), readPolicy: policy({ value: false, locked: true }) };
    await expect(isAgentBrowserAccessAllowed(agent('acme'), lockedOff)).resolves.toMatchObject({
      allowed: false,
      code: 'browser_use_disabled',
      message: expect.stringContaining('by Acme IT. Do not retry'),
    });
  });

  it('uses an unlocked policy value only while config.yaml leaves enabled unset', async () => {
    const readPolicy = policy({ value: false, locked: false });
    await expect(isAgentBrowserAccessAllowed(agent('acme'), { config: config(), readPolicy })).resolves.toMatchObject({
      allowed: false,
    });
    await expect(
      isAgentBrowserAccessAllowed(agent('acme'), { config: config({ enabled: true, enabledSet: true }), readPolicy }),
    ).resolves.toEqual({ allowed: true });
  });

  it('refuses every agent while the policy file is invalid', async () => {
    const readPolicy = async (): Promise<ManagedPolicyResult> => ({ path: '/etc/overdeck/policy.json', invalid: 'unknown key "x"' });
    await expect(isAgentBrowserAccessAllowed(agent('acme'), { config: config(), readPolicy })).resolves.toEqual({
      allowed: false,
      code: 'browser_policy_invalid',
      message: 'The managed policy at /etc/overdeck/policy.json is invalid: unknown key "x"',
    });
  });

  it('never gates the operator caller, and does not read the policy for it', async () => {
    const readPolicy = vi.fn(policy({ value: false, locked: true }));
    await expect(
      isAgentBrowserAccessAllowed({ kind: 'operator' }, { config: config({ enabled: false, enabledSet: true }), readPolicy }),
    ).resolves.toEqual({ allowed: true });
    expect(readPolicy).not.toHaveBeenCalled();
  });
});
