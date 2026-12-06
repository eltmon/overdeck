import { describe, expect, it } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER, normalizeBrowserConfig } from '../../../config-yaml/browser.js';
import type { ManagedPolicy, ManagedPolicyResult } from '../../../policy/managed-policy.js';
import { decideCookieImport, readCookieImportPolicy, type CookieImportConfig } from '../policy.js';

// PAN-6045 D-10: the cookie-import switch and its config keys.

const CONFIG_UNSET: CookieImportConfig = { cookieImport: true, cookieImportSet: false };
const CONFIG_ON: CookieImportConfig = { cookieImport: true, cookieImportSet: true };
const CONFIG_OFF: CookieImportConfig = { cookieImport: false, cookieImportSet: true };

function policyWith(value: boolean, locked: boolean): ManagedPolicy {
  return {
    path: '/etc/overdeck/policy.json',
    organization: 'Acme IT',
    supportUrl: 'https://it.acme.example/browser',
    settings: { 'browser.cookieImport': { value, locked } },
  };
}

const ORGANIZATION_COPY = 'Acme IT turned off cookie import on this machine.';
const CONFIG_COPY = 'Cookie import is off. Set browser.cookie_import: true in ~/.overdeck/config.yaml to turn it on.';

describe('decideCookieImport (PAN-6045 D-10)', () => {
  it('1. an invalid policy file refuses, naming the file and the reason', () => {
    const invalid: ManagedPolicyResult = { path: '/etc/overdeck/policy.json', invalid: 'schemaVersion must be 1' };
    expect(decideCookieImport(CONFIG_ON, invalid)).toEqual({
      allowed: false,
      message: 'Cookie import is off because the policy file /etc/overdeck/policy.json can\'t be read: schemaVersion must be 1.',
      organization: null,
      supportUrl: null,
    });
  });

  it('2. a locked policy value wins over config', () => {
    expect(decideCookieImport(CONFIG_ON, policyWith(false, true))).toEqual({
      allowed: false,
      message: ORGANIZATION_COPY,
      organization: 'Acme IT',
      supportUrl: 'https://it.acme.example/browser',
    });
    expect(decideCookieImport(CONFIG_OFF, policyWith(true, true)).allowed).toBe(true);
  });

  it('3. config wins over an unlocked policy value when it sets the key', () => {
    expect(decideCookieImport(CONFIG_ON, policyWith(false, false)).allowed).toBe(true);
    expect(decideCookieImport(CONFIG_OFF, policyWith(true, false))).toEqual({
      allowed: false,
      message: CONFIG_COPY,
      organization: null,
      supportUrl: null,
    });
  });

  it('4. an unlocked policy value applies when config does not set the key', () => {
    expect(decideCookieImport(CONFIG_UNSET, policyWith(false, false))).toMatchObject({ allowed: false, message: ORGANIZATION_COPY });
  });

  it('5. otherwise cookie import is on', () => {
    expect(decideCookieImport(CONFIG_UNSET, null)).toEqual({ allowed: true, message: null, organization: null, supportUrl: null });
  });
});

describe('readCookieImportPolicy', () => {
  it('refuses when the managed policy is invalid, naming its path', async () => {
    const policy = await readCookieImportPolicy({
      config: () => CONFIG_ON,
      readPolicy: async () => ({ path: '/etc/overdeck/policy.json', invalid: 'not valid JSON (x)' }),
    });
    expect(policy.allowed).toBe(false);
    expect(policy.message).toContain('/etc/overdeck/policy.json');
  });

  it('reads config and policy through its deps', async () => {
    const policy = await readCookieImportPolicy({ config: () => CONFIG_OFF, readPolicy: async () => null });
    expect(policy).toMatchObject({ allowed: false, message: CONFIG_COPY });
  });
});

describe('browser.cookie_import and browser.keep_session_cookies config', () => {
  it('defaults to on, unset, and keeping session cookies', () => {
    expect(DEFAULT_NORMALIZED_BROWSER).toMatchObject({ cookieImport: true, cookieImportSet: false, keepSessionCookies: true });
  });

  it('records that config sets cookie_import', () => {
    expect(normalizeBrowserConfig({ cookie_import: false, keep_session_cookies: false }, DEFAULT_NORMALIZED_BROWSER)).toMatchObject({
      cookieImport: false,
      cookieImportSet: true,
      keepSessionCookies: false,
    });
  });

  it('throws for a value that is not a boolean', () => {
    expect(() => normalizeBrowserConfig({ cookie_import: 'yes' } as never, DEFAULT_NORMALIZED_BROWSER)).toThrow(
      'config.yaml: browser.cookie_import must be true or false (got: yes)',
    );
    expect(() => normalizeBrowserConfig({ keep_session_cookies: 1 } as never, DEFAULT_NORMALIZED_BROWSER)).toThrow(
      'config.yaml: browser.keep_session_cookies must be true or false (got: 1)',
    );
  });
});
