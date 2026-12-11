import { describe, expect, it } from 'vitest';

import type { ManagedPolicy, ManagedPolicyResult } from '../../../policy/managed-policy.js';
import { decideExtensions, readExtensionsPolicy, type ExtensionsConfig } from '../policy.js';

// PAN-6048 D-6: the browser-extensions switch, in the order of decideCookieImport.

const CONFIG_UNSET: ExtensionsConfig = { extensions: true, extensionsSet: false };
const CONFIG_ON: ExtensionsConfig = { extensions: true, extensionsSet: true };
const CONFIG_OFF: ExtensionsConfig = { extensions: false, extensionsSet: true };

function policyWith(value: boolean, locked: boolean): ManagedPolicy {
  return {
    path: '/etc/overdeck/policy.json',
    organization: 'Acme IT',
    supportUrl: 'https://it.acme.example/browser',
    settings: { 'browser.extensions': { value, locked } },
  };
}

const NO_EXTENSIONS_KEY: ManagedPolicy = {
  path: '/etc/overdeck/policy.json',
  organization: 'Acme IT',
  supportUrl: null,
  settings: { 'browser.cookieImport': { value: false, locked: true } },
};

describe('decideExtensions (PAN-6048 D-6)', () => {
  it('1. an invalid policy file turns extensions off, naming the file and the reason', () => {
    const invalid: ManagedPolicyResult = { path: '/etc/overdeck/policy.json', invalid: 'schemaVersion must be 1' };
    expect(decideExtensions(CONFIG_ON, invalid)).toEqual({
      enabled: false,
      locked: true,
      message: "Browser extensions are off because the policy file /etc/overdeck/policy.json can't be read: schemaVersion must be 1.",
    });
  });

  it('2. a locked policy value wins over config', () => {
    expect(decideExtensions(CONFIG_OFF, policyWith(true, true))).toEqual({ enabled: true, locked: true, message: null });
    expect(decideExtensions(CONFIG_ON, policyWith(false, true))).toEqual({
      enabled: false,
      locked: true,
      message: 'Acme IT turned off browser extensions on this machine.',
    });
  });

  it('3. config wins over an unlocked policy value when it sets the key', () => {
    expect(decideExtensions(CONFIG_ON, policyWith(false, false))).toEqual({ enabled: true, locked: false, message: null });
    expect(decideExtensions(CONFIG_OFF, policyWith(true, false))).toMatchObject({ enabled: false, locked: false });
  });

  it('3. config false with no policy turns extensions off and says how to turn them on', () => {
    const decision = decideExtensions(CONFIG_OFF, null);
    expect(decision).toMatchObject({ enabled: false, locked: false });
    expect(decision.message).toContain('browser.extensions: true');
  });

  it('4. an unlocked policy value applies when config does not set the key', () => {
    expect(decideExtensions(CONFIG_UNSET, policyWith(false, false))).toEqual({
      enabled: false,
      locked: false,
      message: 'Acme IT turned off browser extensions by default. Turn them on in Settings → Browser → Extensions.',
    });
    expect(decideExtensions(CONFIG_UNSET, policyWith(true, false))).toEqual({ enabled: true, locked: false, message: null });
  });

  it('5. on when neither config nor policy says otherwise', () => {
    expect(decideExtensions(CONFIG_UNSET, null)).toEqual({ enabled: true, locked: false, message: null });
    expect(decideExtensions(CONFIG_UNSET, NO_EXTENSIONS_KEY)).toEqual({ enabled: true, locked: false, message: null });
  });
});

describe('readExtensionsPolicy', () => {
  it('reads config and the policy through its deps', async () => {
    const decision = await readExtensionsPolicy({
      config: () => CONFIG_OFF,
      readPolicy: async () => policyWith(true, true),
    });
    expect(decision).toEqual({ enabled: true, locked: true, message: null });
  });
});
